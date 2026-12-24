import assert from "node:assert/strict";
import { type AddressInfo, createServer } from "node:net";
import { type TestContext, test } from "node:test";
import { Throttle } from "../src/api/connection.ts";
import { OpenAIClient, openaiFormat, toWire } from "../src/api/openai.ts";
import { ApiError, ContextOverflow, IncompleteReply } from "../src/api/types.ts";
import type { Model } from "../src/config.ts";
import { Interrupted } from "../src/text.ts";
import { call, error, FakeOpenAI, text, tools } from "./fake-openai.ts";
import { FakeClock, fakeModel } from "./helpers.ts";

const HELLO = { messages: [openaiFormat.user("hi")] };

async function start(t: TestContext, settings: Partial<Model> = {}) {
  const server = await FakeOpenAI.start();
  t.after(() => server.close());
  const notices: string[] = [];
  const clock = new FakeClock();
  const client = new OpenAIClient(fakeModel(server.url, settings), { notify: (n) => notices.push(n), clock });
  return { server, client, clock, notices };
}

test("streams text and reports usage", async (t) => {
  const { server, client } = await start(t);
  server.replies = [text(["Hel", "lo"], { usage: [10, 5], reasoning: "hmm" })];
  const events: unknown[] = [];
  const reply = await client.reply(HELLO, { onEvent: (...event) => events.push(event) });
  assert.equal(reply.text, "Hello");
  assert.equal(reply.message.reasoning_content, "hmm");
  assert.deepEqual([reply.tokens, reply.usageReported], [15, true]);
  assert.deepEqual(events, [
    ["reasoning", "hmm"],
    ["text", "Hel"],
    ["text", "lo"],
  ]);
});

test("estimates tokens without usage", async (t) => {
  const { server, client } = await start(t);
  server.replies = [text("ok")];
  const reply = await client.reply({ messages: [openaiFormat.user("x".repeat(4000))] });
  assert(!reply.usageReported);
  assert(reply.tokens >= 1000 && reply.tokens < 1200);
});

test("joins split and parallel tool calls", async (t) => {
  const { server, client } = await start(t);
  const a = call("read_file", { path: "a.py" }, "a", 0);
  const b = call("read_file", { path: "b.py" }, "b", 1);
  const mixed = [a.slice(0, 1), b.slice(0, 1), a.slice(1, 2), b.slice(1, 2), a.slice(2), b.slice(2)];
  server.replies = [tools(mixed)];
  const { calls } = await client.reply(HELLO);
  assert.deepEqual(
    calls.map((c) => [c.id, JSON.parse(c.arguments).path]),
    [
      ["a", "a.py"],
      ["b", "b.py"],
    ],
  );
});

test("separates calls that all claim index zero", async (t) => {
  const { server, client } = await start(t);
  server.replies = [tools([call("grep", { pattern: "x" }, "a"), call("grep", { pattern: "y" }, "b")])];
  const { calls } = await client.reply(HELLO);
  assert.deepEqual(
    calls.map((c) => JSON.parse(c.arguments).pattern),
    ["x", "y"],
  );
});

test("fills in a missing call id", async (t) => {
  const { server, client } = await start(t);
  server.replies = [tools([call("grep", { pattern: "x" }, null)])];
  assert.match((await client.reply(HELLO)).calls[0]?.id ?? "", /^call_\w{12}$/);
});

test("a cut-off stream is an error", async (t) => {
  const { server, client } = await start(t);
  server.replies = [tools([call("bash", { command: "ls" })], { finish: null })];
  await assert.rejects(client.reply(HELLO), IncompleteReply);
});

test("waits and retries when rate limited", async (t) => {
  const { server, client, clock, notices } = await start(t);
  server.replies = [error(429, "slow down"), error(429, "slow down"), text("ok")];
  assert.equal((await client.reply(HELLO)).text, "ok");
  assert.deepEqual(clock.waits, [15, 30]);
  assert.equal(notices.length, 2);
});

test("stops asking for usage if refused", async (t) => {
  const { server, client } = await start(t);
  server.replies = [error(400, "unknown field stream_options"), text("ok"), text("ok")];
  await client.reply(HELLO);
  await client.reply(HELLO);
  assert.deepEqual(
    server.requests.map((r) => "stream_options" in r),
    [true, false, false],
  );
});

test("explains errors", async (t) => {
  const { server, client } = await start(t);
  server.replies = [
    error(400, "maximum context length is 8192 tokens"),
    error(401, "bad key"),
    error(404, "nope"),
  ];
  await assert.rejects(client.reply(HELLO), ContextOverflow);
  await assert.rejects(client.reply(HELLO), /Access was refused/);
  await assert.rejects(client.reply(HELLO), /fake-model/);
});

test("a silent server is reported once and not retried", async (t) => {
  const sockets: { destroy(): void }[] = [];
  const quiet = createServer((socket) => sockets.push(socket)); // accepts connections, never answers
  await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    quiet.close();
  });
  const model = fakeModel(`http://127.0.0.1:${(quiet.address() as AddressInfo).port}/v1`);
  const client = new OpenAIClient(model, { silenceLimit: 300 });
  await assert.rejects(client.reply(HELLO), /fake accepted the request but sent nothing back for 0.3s/);
  assert.equal(sockets.length, 1);
});

test("retries server errors visibly", async (t) => {
  const { server, client, clock, notices } = await start(t);
  server.replies = [
    error(502, "bad gateway"),
    text("ok"),
    error(503, "busy"),
    error(503, "busy"),
    error(503, "busy"),
  ];
  assert.equal((await client.reply(HELLO)).text, "ok");
  assert.match(notices[0] ?? "", /502/);
  await assert.rejects(client.reply(HELLO), /503/);
  assert.deepEqual(clock.waits, [2, 2, 5]);
});

test("explains an unreachable server", async () => {
  const gone = await FakeOpenAI.start();
  const { url } = gone;
  gone.close();
  const clock = new FakeClock();
  const client = new OpenAIClient(fakeModel(url), { clock });
  await assert.rejects(
    client.reply(HELLO),
    /Could not reach http:\/\/127.0.0.1:\d+\/v1: connect ECONNREFUSED/,
  );
  assert.deepEqual(clock.waits, [2, 5]);
});

test("Ctrl-C stops a request at once", async (t) => {
  const { server, client } = await start(t);
  const controller = new AbortController();
  server.replies = [
    () => {
      controller.abort();
      return text("too late");
    },
  ];
  await assert.rejects(client.reply(HELLO, { signal: controller.signal }), Interrupted);
});

test("the wire format drops private keys and foreign reasoning", () => {
  const messages = [
    { role: "assistant", content: "a", reasoning_content: "r1", _model: "one" },
    { role: "assistant", content: "b", reasoning_content: "r2", _model: "two" },
  ];
  const wire = toWire(messages, "two");
  assert(!("reasoning_content" in (wire[0] ?? {})));
  assert.equal(wire[1]?.reasoning_content, "r2");
  assert(wire.every((m) => !("_model" in m)));
  assert(!("reasoning_content" in (toWire(messages, "two", false)[1] ?? {})));
});

test("the wire format merges user messages and fixes bad arguments", () => {
  const bad = { id: "1", type: "function", function: { name: "bash", arguments: '{"command": "l' } };
  const messages = [
    { role: "user", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "", tool_calls: [bad] },
  ];
  const wire = toWire(messages, "m");
  assert.deepEqual(
    wire.map((m) => m.role),
    ["user", "assistant"],
  );
  assert.equal(wire[0]?.content, "a\n\nb");
  assert.equal(wire[1]?.tool_calls?.[0]?.function.arguments, "{}");
  assert.equal(messages[0]?.content, "a"); // the stored conversation is untouched
  assert.equal(bad.function.arguments, '{"command": "l');
});

test("the throttle spreads requests over a minute", async () => {
  const clock = new FakeClock();
  const throttle = new Throttle(2, clock);
  for (let i = 0; i < 3; i++) {
    await throttle.wait(() => {});
    clock.time += 1000;
  }
  assert.deepEqual(clock.waits, [58]);
});

test("extra settings reach the server", async (t) => {
  const { server, client } = await start(t, { maxTokens: 99, extraBody: { top_k: 5 } });
  server.replies = [text("ok")];
  await client.reply({ ...HELLO, system: "SYSTEM" });
  const [request] = server.requests;
  assert.deepEqual([request.max_tokens, request.top_k, request.tools], [99, 5, undefined]);
  assert.deepEqual(request.messages[0], { role: "system", content: "SYSTEM" });
});

test("an error inside the stream is not mistaken for a broken connection", async (t) => {
  const { server, client } = await start(t);
  server.replies = [{ ...text("Hel", { finish: null }), errorAtEnd: "out of memory" }];
  await assert.rejects(client.reply(HELLO), (e) => {
    assert(e instanceof ApiError && !(e instanceof IncompleteReply));
    assert.match(e.message, /reported an error while replying: out of memory/);
    return true;
  });
});
