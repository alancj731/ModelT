import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { AnthropicClient, anthropicFormat } from "../src/api/anthropic.ts";
import type { ConnectionOptions } from "../src/api/connection.ts";
import { listModels } from "../src/api/index.ts";
import { ApiError, ContextOverflow, Declined, IncompleteReply } from "../src/api/types.ts";
import type { Model } from "../src/config.ts";
import { Agent, NOTE } from "../src/loop.ts";
import { Session, SUMMARY_HEADER } from "../src/session.ts";
import { offeredTools } from "../src/tools/index.ts";
import { error, FakeAnthropic, handover, refuse, reply, say, thinking, use } from "./fake-anthropic.ts";
import {
  assertValidHistory,
  FakeClock,
  fakeModel,
  makeWorkspace,
  setEnv,
  temporaryFolder,
} from "./helpers.ts";

const HELLO = { system: "SYSTEM", messages: [anthropicFormat.user("hi")], tools: offeredTools(false) };

function claude(baseUrl: string, settings: Partial<Model> = {}): Model {
  const provider = { name: "claude", apiFormat: "anthropic" as const, baseUrl };
  return fakeModel(baseUrl, { id: "claude-fake", provider, ...settings });
}

async function start(t: TestContext, settings: Partial<Model> = {}, options: ConnectionOptions = {}) {
  const server = await FakeAnthropic.start();
  t.after(() => server.close());
  const space = makeWorkspace(t);
  const model = claude(server.url, settings);
  const notify = (n: string) => space.ui.notice(n);
  const connect = () => new AnthropicClient(model, { notify, clock: new FakeClock(), ...options });
  const client = connect();
  const session = new Session(join(space.folder, "sessions"), {
    cwd: space.project,
    apiFormat: "anthropic",
    model: "fake",
    date: "2026-01-01",
    system: "SYSTEM",
    tools: offeredTools(false),
  });
  const agent = new Agent(client, space.tools, session, space.ui);
  const valid = () => assertValidHistory(anthropicFormat, agent.session.messages);
  return { server, client, connect, session, agent, valid, ...space };
}

/** The kinds of blocks in every message of a request. */
// biome-ignore lint/suspicious/noExplicitAny: a request as the server saw it
const shape = (request: any): string[] =>
  // biome-ignore lint/suspicious/noExplicitAny: see above
  request.messages.map((m: any) => m.content.map((b: any) => b.type).join(" "));

test("sends the settings we chose and counts cached tokens", async (t) => {
  const { server, client } = await start(t);
  const usage = { input_tokens: 3, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
  server.replies = [reply([thinking(), say("Hello")], { usage })];
  const result = await client.reply(HELLO);
  assert.deepEqual([result.text, result.complete], ["Hello", true]);
  assert.deepEqual([result.tokens, result.usageReported], [1208, true]);
  const [request] = server.requests;
  assert.equal(request.system, "SYSTEM");
  assert.deepEqual(request.cache_control, { type: "ephemeral" });
  assert.deepEqual(request.thinking, { type: "adaptive", display: "updates" });
  assert.deepEqual(request.output_config, { effort: "medium" });
  assert.equal(request.fallbacks, "default");
  assert.equal(request.max_tokens, 64_000);
  assert.equal(request.tools[0].eager_input_streaming, true);
  assert.equal(request.tools[0].input_schema.type, "object");
  assert.match(
    String(server.headers[0]?.["anthropic-beta"]),
    /server-side-fallback.*thinking-display-updates/,
  );
});

test("uses the configured effort, reply size and extra settings", async (t) => {
  const { server, client } = await start(t, { effort: "high", maxTokens: 9, extraBody: { speed: "fast" } });
  server.replies = [reply([say("ok")])];
  await client.reply(HELLO);
  const { output_config, max_tokens, speed } = server.requests[0];
  assert.deepEqual([output_config.effort, max_tokens, speed], ["high", 9, "fast"]);
});

test("thinking goes back unchanged through a whole turn, and results share a message", async (t) => {
  const { server, agent, project, ui, valid } = await start(t);
  writeFileSync(join(project, "a.py"), "x = 1\n");
  const read = (id: string) => use("read_file", { path: "a.py" }, id);
  server.replies = [
    reply([thinking(), thinking("Looking at a.py."), read("a"), thinking("Once more."), read("b")]),
    reply([thinking(), say("It is 1.")]),
    reply([thinking(), say("Bye.")]),
  ];
  await agent.run("what is x?");
  await agent.run("thanks");
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(shape(server.requests[2]), [
    "text",
    "thinking thinking tool_use thinking tool_use",
    "tool_result tool_result",
    "thinking text",
    "text",
  ]);
  // Claude's notes between tool calls are shown, each on its own line.
  assert.equal(ui.text, "Looking at a.py.\nOnce more.It is 1.Bye.");
  valid();
});

test("a resumed session sends exactly the same start", async (t) => {
  const { server, agent, session, connect, tools, ui } = await start(t);
  server.replies = [
    reply([thinking(), use("bash", { command: "echo hi" })]),
    reply([thinking(), say("a")]),
    reply([say("b")]),
  ];
  await agent.run("one");
  const again = new Agent(connect(), tools, Session.load(session.path), ui);
  await again.run("two");
  assert.deepEqual(ui.errors, []);
  const [, before, after] = server.requests;
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages);
  assert.deepEqual([after.system, after.tools], [before.system, before.tools]);
});

test("compaction removes the thinking from the messages it keeps", async (t) => {
  const { server, agent, session, ui, valid } = await start(t, { contextWindow: 8_000 });
  const long = "x".repeat(6_000);
  server.replies = [
    ...["a", "b", "c", "d"].map((name) => reply([thinking(), say(name + long)])),
    reply([thinking(), say("THE SUMMARY")]),
    reply([thinking(), say("e")]),
    reply([say("f")]),
  ];
  for (const question of ["1", "2", "3", "4"]) await agent.run(question);
  assert(await agent.compact());
  await agent.run("5");
  await agent.run("6");
  assert.deepEqual(ui.errors, []);
  assert.equal(server.requests[4].system, undefined);
  assert.equal(server.requests[4].cache_control, undefined);
  const last = server.requests.at(-1);
  assert(last.messages[0].content[0].text.startsWith(`${SUMMARY_HEADER}THE SUMMARY`));
  // Only the thinking from after the summary is left.
  assert.deepEqual(shape(last).slice(-3), ["text", "thinking text", "text"]);
  assert.equal(shape(last).join(" ").split("thinking").length, 2);
  assert.deepEqual(Session.load(session.path).messages, session.messages);
  valid();
});

test("the fake server notices a changed past, and ModelT recovers from it", async (t) => {
  const { server, agent, session, ui } = await start(t);
  server.replies = [reply([thinking(), say("a")]), reply([say("b")]), reply([say("c")])];
  await agent.run("one");
  session.messages[0] = anthropicFormat.user("changed");
  await agent.run("two");
  await agent.run("three");
  assert.equal(server.requests.length, 4); // one was rejected and sent again
  assert.equal(server.requests[2].thinking.block_binding.prefix_mismatch_behavior, "drop_block");
  assert.match(String(server.headers[2]?.["anthropic-beta"]), /thinking-binding-controls/);
  assert.equal(ui.notices.filter((n) => n.includes("goes on without it")).length, 1);
  assert.deepEqual(ui.errors, []);
});

test("another model takes over after a refusal", async (t) => {
  const { server, agent, ui, valid } = await start(t);
  const iterations = [
    { type: "message", model: "claude-fake" },
    { type: "fallback_message", model: "old" },
  ];
  const sticky = [{ type: "fallback_message", model: "old" }];
  const before = [thinking(), say("Let me "), use("bash", { command: "touch no" }, "gone"), thinking()];
  server.replies = [
    reply([...before, handover("claude-fake", "old"), thinking(), say("see.")], { iterations }),
    reply([thinking(), say("b")], { iterations: sticky }),
    reply([thinking(), say("c")]),
    reply([thinking(), say("d")], { iterations: sticky }),
  ];
  for (const question of ["1", "2", "3", "4"]) await agent.run(question);
  assert.deepEqual(ui.errors, []);
  assert.equal(ui.text, "Let me see.bcd");
  // Its thinking and tool calls from before the handover are left out.
  assert.equal(shape(server.requests[1])[1], "text fallback thinking text");
  assert.deepEqual(ui.notices, [
    "claude-fake declined this request (cyber). old takes over.",
    "old is answering, because claude-fake declined an earlier request.",
  ]);
  valid();
});

test("a declined turn is taken out, so that the session can go on", async (t) => {
  const { server, agent, session, project, ui, valid } = await start(t);
  server.replies = [
    reply([thinking(), say("a")]),
    reply([thinking(), use("bash", { command: "touch made" })]),
    refuse([say("Well"), use("bash", { command: "touch never" }, "t2")]),
    reply([say("c")]),
  ];
  await agent.run("one");
  await agent.run("two");
  assert.match(ui.errors[0] ?? "", /claude-fake declined this request \(cyber\)\. Not allowed\./);
  assert.match(ui.notices.at(-1) ?? "", /taken out.*already made to files/);
  assert(existsSync(join(project, "made")) && !existsSync(join(project, "never")));
  await agent.run("three");
  assert.deepEqual(shape(server.requests.at(-1)), ["text", "thinking text", "text"]);
  assert.deepEqual(Session.load(session.path).messages, session.messages);
  valid();
});

test("a refusal without any output is not an empty reply", async (t) => {
  const { server, client } = await start(t);
  server.replies = [refuse()];
  await assert.rejects(client.reply(HELLO), Declined);
});

test("broken or cut-off tool input never runs", async (t) => {
  const { server, agent, project, ui, valid } = await start(t);
  server.replies = [
    reply([
      thinking(),
      use("bash", '{"command": "touch a', "t1"),
      thinking("Next."),
      use("bash", { command: "ls" }, "t2"),
    ]),
    reply([thinking(), use("bash", { command: "touch b" })], { stop: "max_tokens" }),
    reply([say("ok")]),
  ];
  await agent.run("go");
  assert.deepEqual(ui.errors, []);
  assert(!existsSync(join(project, "a")) && !existsSync(join(project, "b")));
  const [bad, , cut] = server.requests[2].messages.flatMap((m: { content: { content?: string }[] }) =>
    m.content.flatMap((b) => b.content ?? []),
  );
  assert.match(bad, /not valid JSON/);
  assert.match(cut, /ended early \(max_tokens\)/);
  valid();
});

test("a reply that is cut off is asked for again", async (t) => {
  const { server, agent, ui, valid } = await start(t);
  server.replies = [reply([thinking(), say("Hal")], { stop: null }), reply([say("Whole.")])];
  await agent.run("go");
  assert.match(ui.notices[0] ?? "", /cut off.*Trying once more/);
  assert(server.requests[1].messages[0].content[1].text.startsWith(NOTE));
  valid();
});

test("options that a model does not know are left out", async (t) => {
  const { server, client, ui } = await start(t, { effort: "max" });
  server.replies = [
    error(400, "thinking.adaptive.display: Input should be 'summarized' or 'omitted'"),
    error(400, "adaptive thinking is not supported on this model"),
    error(400, "This model does not support the effort parameter."),
    error(400, "tools.0.custom.eager_input_streaming: Extra inputs are not permitted"),
    error(400, "fallbacks: Extra inputs are not permitted"),
    reply([say("ok")]),
    reply([say("ok")]),
  ];
  assert.equal((await client.reply(HELLO)).text, "ok");
  await client.reply(HELLO);
  assert.equal(server.requests.length, 7);
  const { thinking: t1, output_config, fallbacks, tools } = server.requests[6];
  assert.deepEqual([t1, output_config, fallbacks], [undefined, undefined, undefined]);
  assert(!("eager_input_streaming" in tools[0]));
  assert.deepEqual(ui.notices, ['claude-fake does not accept effort = "max", so it was left out.']);
});

test("reasoning of a model without progress notes is not shown as text", async (t) => {
  const { server, client } = await start(t);
  server.replies = [error(400, "thinking.adaptive.display: bad"), reply([thinking("secret"), say("ok")])];
  const events: string[] = [];
  await client.reply(HELLO, { onEvent: (kind, text) => events.push(`${kind}:${text}`) });
  assert.deepEqual(events, ["reasoning:", "reasoning:secret", "text:o", "text:k"]);
});

test("a server that only pings is still alive, but a silent one is not", async (t) => {
  const { server, client } = await start(t, {}, { silenceLimit: 500 });
  server.replies = [reply([say("slow")], { pings: 40 })]; // 800 ms
  assert.equal((await client.reply(HELLO)).text, "slow");
  const quiet = await start(t, {}, { silenceLimit: 10 });
  quiet.server.replies = [reply([say("slow")], { pings: 5 })];
  await assert.rejects(quiet.client.reply(HELLO), IncompleteReply);
});

test("explains errors", async (t) => {
  const { server, client } = await start(t);
  const cases: [number, string, RegExp][] = [
    [401, "invalid x-api-key", /Access was refused. Check your Claude sign-in/],
    [404, "model: claude-fake", /'claude-fake' was not found/],
    [400, "messages.0: thinking is odd", /rejected the request: messages.0: thinking is odd/],
    [400, "Your credit balance is too low", /credit balance is too low/],
  ];
  for (const [status, message, expected] of cases) {
    server.replies = [error(status, message)];
    await assert.rejects(client.reply(HELLO), (e) => e instanceof ApiError && expected.test(e.message));
  }
  server.replies = [error(400, "prompt is too long: 210000 tokens > 200000 maximum")];
  await assert.rejects(client.reply(HELLO), ContextOverflow);
  server.replies = [error(529, "Overloaded"), reply([say("ok")])];
  assert.equal((await client.reply(HELLO)).text, "ok");
});

test("only Anthropic itself gets the user's own sign-in", async (t) => {
  const { server, client, connect } = await start(t);
  setEnv(t, { ANTHROPIC_API_KEY: "sekrit", ANTHROPIC_AUTH_TOKEN: "sekrit" });
  server.replies = [reply([say("ok")]), reply([say("ok")])];
  await client.reply(HELLO);
  await connect().reply(HELLO);
  assert.deepEqual(await listModels(claude(server.url).provider), ["claude-fake"]);
  assert.equal(server.headers.length, 3);
  assert.doesNotMatch(JSON.stringify(server.headers), /sekrit/);
});

test("says how to sign in when there is no way to", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => assert.fail("nothing may be sent"));
  const home = temporaryFolder(t);
  setEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: home,
    ANTHROPIC_CONFIG_DIR: home,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    ANTHROPIC_PROFILE: undefined,
  });
  const model = claude("https://api.anthropic.com");
  await assert.rejects(new AnthropicClient(model).reply(HELLO), /ant auth login.*ANTHROPIC_API_KEY/s);
  await assert.rejects(listModels(model.provider), /ant auth login/);
  assert.equal(fetched.mock.callCount(), 0);
});
