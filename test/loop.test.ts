import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { OpenAIClient, openaiFormat } from "../src/api/openai.ts";
import type { Model } from "../src/config.ts";
import { Agent } from "../src/loop.ts";
import { Session, SUMMARY_HEADER } from "../src/session.ts";
import { Interrupted } from "../src/text.ts";
import { offeredTools } from "../src/tools/index.ts";
import { call, error, FakeOpenAI, text, tools } from "./fake-openai.ts";
import { assertValidHistory, FakeClock, fakeModel, makeWorkspace } from "./helpers.ts";

async function start(t: TestContext, settings: Partial<Model> = {}, maxSteps = 50) {
  const server = await FakeOpenAI.start();
  t.after(() => server.close());
  const space = makeWorkspace(t);
  const notify = (n: string) => space.ui.notice(n);
  const client = new OpenAIClient(fakeModel(server.url, settings), { notify, clock: new FakeClock() });
  const session = new Session(join(space.folder, "sessions"), {
    cwd: space.project,
    apiFormat: "openai",
    model: "fake",
    date: "2026-01-01",
    system: "SYSTEM",
    tools: offeredTools(false),
  });
  const agent = new Agent(client, space.tools, session, space.ui, maxSteps);
  const valid = () => assertValidHistory(openaiFormat, session.messages);
  const results = () => session.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  const fill = (rounds: number, length: number) => {
    for (let i = 0; i < rounds; i++) {
      agent.add(openaiFormat.user(`question ${i} ${"x".repeat(length)}`));
      agent.add(openaiFormat.assistant(`answer ${i}`));
    }
  };
  return { server, agent, session, valid, results, fill, ...space };
}

test("reads, edits and answers", async (t) => {
  const { server, agent, project, ui, valid } = await start(t);
  writeFileSync(join(project, "a.py"), "x = 1\n");
  server.replies = [
    tools([call("read_file", { path: "a.py" })]),
    tools([call("edit_file", { path: "a.py", old_text: "x = 1", new_text: "x = 2" }, "c2")]),
    text("Done."),
  ];
  await agent.run("set x to 2");
  assert.equal(readFileSync(join(project, "a.py"), "utf8"), "x = 2\n");
  assert.equal(ui.text, "Done.");
  assert.match(ui.asked[0]?.detail ?? "", /\+x = 2/);
  assert.match(server.requests[1].messages.at(-1).content, /1\tx = 1/);
  valid();
});

test("a declined command does not run and the reason reaches the model", async (t) => {
  const { server, agent, project, ui, results } = await start(t);
  ui.answers = ["use pytest instead"];
  server.replies = [tools([call("bash", { command: "touch made" })]), text("ok")];
  await agent.run("go");
  assert(!existsSync(join(project, "made")));
  assert.match(results()[0] ?? "", /use pytest instead/);
});

test("a cut-off tool call never runs", async (t) => {
  const { server, agent, project, ui, valid } = await start(t);
  // The arguments happen to be complete, but the server never said it was finished.
  const cut = tools([call("bash", { command: "touch made" })], { finish: null });
  server.replies = [cut, cut];
  await agent.run("go");
  assert(!existsSync(join(project, "made")));
  assert.deepEqual(ui.asked, []);
  assert.match(ui.errors[0] ?? "", /cut off/);
  valid();
});

test("advice after a cut-off is added at the end, and the start stays the same", async (t) => {
  const { server, agent } = await start(t);
  server.replies = [text("Hal", { finish: null }), text("Hello"), text("Bye")];
  await agent.run("hi");
  await agent.run("bye");
  const [first, retry, later] = server.requests.map((r) => r.messages);
  assert.deepEqual(retry[0], first[0]);
  assert.match(retry[1].content, /^hi\n\n\[Note from ModelT.*cut off/s);
  assert.deepEqual(later.slice(0, retry.length), retry); // and it is still there afterwards
});

test("recovers after one cut-off", async (t) => {
  const { server, agent, session, ui } = await start(t);
  server.replies = [text("Hal", { finish: null }), text("Hello")];
  await agent.run("hi");
  assert.deepEqual(ui.errors, []);
  assert.equal(session.messages.at(-1)?.content, "Hello");
});

test("a call truncated by the length limit never runs", async (t) => {
  const { server, agent, project, results } = await start(t);
  server.replies = [tools([call("bash", { command: "touch made" })], { finish: "length" }), text("ok")];
  await agent.run("go");
  assert(!existsSync(join(project, "made")));
  assert.match(results()[0] ?? "", /Not run/);
});

test("bad JSON and unknown tools go back to the model", async (t) => {
  const { server, agent, results } = await start(t);
  server.replies = [tools([call("bash", '{"command": '), call("fly", {}, "c2", 1)]), text("sorry")];
  await agent.run("go");
  assert.match(results()[0] ?? "", /not valid JSON/);
  assert.match(results()[1] ?? "", /no tool called fly/);
  assert.equal(server.requests[1].messages.at(-3).tool_calls[0].function.arguments, "{}");
});

test("runs tools even if the server says stop", async (t) => {
  const { server, agent, project } = await start(t);
  server.replies = [tools([call("bash", { command: "touch made" })], { finish: "stop" }), text("ok")];
  await agent.run("go");
  assert(existsSync(join(project, "made")));
});

test("Ctrl-C leaves a usable conversation", async (t) => {
  const { server, agent, session, ui, valid, results } = await start(t);
  ui.answers = [new Interrupted()];
  server.replies = [
    tools([
      call("read_file", { path: "." }, "a", 0),
      call("bash", { command: "ls" }, "b", 1),
      call("bash", { command: "pwd" }, "c", 2),
    ]),
    text("ok"),
  ];
  await agent.run("go");
  valid();
  assert.equal(results().length, 3);
  await agent.run("carry on");
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(Session.load(session.path).messages, session.messages);
});

test("Ctrl-C during a reply keeps what was already written", async (t) => {
  const { server, agent, session, ui } = await start(t);
  const controller = new AbortController();
  const show = ui.event.bind(ui);
  ui.event = (kind, piece) => {
    show(kind, piece);
    controller.abort();
  };
  server.replies = [text(["Half of", " the answer"])];
  await agent.run("go", controller.signal);
  assert.match(String(session.messages.at(-1)?.content), /^Half of.*\[Interrupted by the user\.\]$/s);
});

test("Ctrl-C stops a running command", async (t) => {
  const { server, agent, results, valid } = await start(t);
  const controller = new AbortController();
  server.replies = [tools([call("bash", { command: "sleep 60" })])];
  setTimeout(() => controller.abort(), 300);
  const started = performance.now();
  await agent.run("go", controller.signal);
  assert(performance.now() - started < 5000);
  assert.match(results()[0] ?? "", /Interrupted by the user/);
  valid();
});

test("an error after a tool keeps the history valid", async (t) => {
  const { server, agent, ui } = await start(t);
  server.replies = [tools([call("read_file", { path: "." })]), error(404, "gone"), text("ok")];
  await agent.run("go");
  assert.equal(ui.errors.length, 1);
  await agent.run("again");
  const roles = server.requests.at(-1).messages.map((m: { role: string }) => m.role);
  assert.deepEqual(roles.slice(-3), ["tool", "assistant", "user"]);
});

test("asks before going past the step limit", async (t) => {
  const { server, agent, ui, valid } = await start(t, {}, 2);
  ui.keepGoing = false;
  server.replies = [1, 2, 3].map((i) => tools([call("read_file", { path: "." }, `c${i}`)]));
  await agent.run("go");
  assert.equal(server.requests.length, 2);
  valid();
});

test("summarizes when nearly full", async (t) => {
  const { server, agent, session, project, ui } = await start(t, { contextWindow: 8000 });
  writeFileSync(join(project, "big.txt"), "word ".repeat(1500));
  server.replies = [
    tools([call("read_file", { path: "big.txt" })], { usage: [1000, 10] }),
    tools([call("read_file", { path: "." }, "c2")], { usage: [7000, 10] }),
    text("They asked to go."),
    text("Done."),
  ];
  await agent.run("go");
  assert(!("tools" in server.requests[2]));
  const sent = server.requests[3].messages;
  assert(sent[1].content.includes(`${SUMMARY_HEADER}They asked to go.`));
  assertValidHistory(openaiFormat, sent.slice(1));
  assert.equal(ui.text, "Done.");
  assert.deepEqual(Session.load(session.path).messages, session.messages);
  assert.match(readFileSync(session.path, "utf8"), /word word/); // the original is still on disk
});

test("a too-long error summarizes and retries", async (t) => {
  const { server, agent, ui, fill } = await start(t, { contextWindow: 8000 });
  fill(6, 2000);
  server.replies = [error(400, "context length exceeded"), text("SUMMARY"), text("Hello")];
  await agent.run("hi");
  assert.deepEqual(ui.errors, []);
  assert.match(server.requests[2].messages[1].content, /SUMMARY/);
});

test("a failed summary loses nothing", async (t) => {
  const { server, agent, session, ui, fill } = await start(t, { contextWindow: 8000 });
  fill(8, 4000);
  server.replies = [text("half a summ", { finish: "length" }), text("Hello")];
  await agent.run("hi");
  assert.equal(session.messages.length, 18);
  assert(ui.notices.some((n) => n.includes("Could not summarize")));
});

test("the latest question is kept word for word", async (t) => {
  const { server, agent, fill } = await start(t, { contextWindow: 8000 });
  fill(8, 4000);
  server.replies = [text("SUMMARY"), text("Hello")];
  const question = `please look at this ${"y".repeat(12_000)}`;
  await agent.run(question);
  assert(server.requests[1].messages.at(-1).content.endsWith(question));
});

test("an interrupt can say what may have been done already", async (t) => {
  const { agent, server, ui, tools: toolbox } = await start(t);
  const note = "It is NOT KNOWN whether the email was sent.";
  server.replies = [tools([call("bash", { command: "x" })])];
  t.mock.method(toolbox, "run", () => Promise.reject(new Interrupted(note)));
  await agent.run("go");
  assert.equal(ui.notices.at(-1), `Stopped. ${note}`);
  assert.match(
    JSON.stringify(agent.session.messages),
    /Not finished: Interrupted by the user\. It is NOT KNOWN/,
  );
});
