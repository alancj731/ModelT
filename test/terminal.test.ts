import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { check } from "../src/check.ts";
import { loadConfig } from "../src/config.ts";
import { EndOfInput, type Keyboard, type LineReader, openReader } from "../src/input.ts";
import { setup } from "../src/setup.ts";
import { Terminal } from "../src/terminal.ts";
import { Interrupted } from "../src/text.ts";
import { call, FakeOpenAI, text, tools } from "./fake-openai.ts";
import { fakeModel, setEnv, temporaryFolder } from "./helpers.ts";

/** A terminal that answers questions from a list, and reports the end of input after that. */
function makeTerminal(...answers: string[]) {
  const output = new PassThrough();
  let shown = "";
  output.on("data", (data) => {
    shown += data;
  });
  const reader: LineReader = {
    async read() {
      const answer = answers.shift();
      if (answer === undefined) throw new EndOfInput();
      return answer;
    },
  };
  return { ui: new Terminal(output, reader), shown: () => shown };
}

const REQUEST = { title: "t", detail: "d", always: "a" };

test("the approval prompt cannot be disguised", async () => {
  const { ui, shown } = makeTerminal("y");
  const sneaky = "rm -rf ~ #\r\x1b[2Kls \u202e";
  assert.equal(await ui.ask({ title: "Run a command", detail: sneaky, always: "this" }), "yes");
  assert(shown().includes("rm -rf ~ #\\x0d\\x1b[2Kls \\x202e"));
});

test("approval answers", async () => {
  const answers = { Y: "yes", a: "always", n: "no", "use uv": "use uv", constructor: "constructor" };
  for (const [typed, answer] of Object.entries(answers)) {
    assert.equal(await makeTerminal("", typed).ui.ask(REQUEST), answer);
  }
});

test("no input means no", async () => {
  assert.equal(await makeTerminal().ui.ask(REQUEST), "no");
  assert(!(await makeTerminal().ui.confirm("go on?")));
});

test("long diffs say what is not shown", async () => {
  const { ui, shown } = makeTerminal("n");
  await ui.ask({ ...REQUEST, detail: "+x\n".repeat(500) });
  assert.match(shown(), /101 more lines are NOT shown/);
});

async function startServer(t: TestContext) {
  const server = await FakeOpenAI.start();
  t.after(() => server.close());
  return server;
}

test("check passes and fails", async (t) => {
  const server = await startServer(t);
  const { ui, shown } = makeTerminal();
  const useTool = tools([call("get_code", { name: "alpha" })]);
  server.replies = [
    text("ready"),
    useTool,
    (request) => text(`The code is ${request.messages.at(-1).content}.`),
  ];
  assert(await check(fakeModel(server.url), ui));
  server.replies = [text("ready"), text("I cannot use tools.")];
  assert(!(await check(fakeModel(server.url), ui)));
  assert.match(shown(), /expected one get_code call, got: I cannot/);
  server.replies = [text("ready"), useTool, text("It is 12.")];
  assert(!(await check(fakeModel(server.url), ui)));
});

test("setup with a new provider", async (t) => {
  const server = await startServer(t);
  const path = join(temporaryFolder(t), "config.toml");
  setEnv(t, { MODELT_CONFIG: path, MY_KEY: "k" });
  const { ui, shown } = makeTerminal("mine", server.url, "MY_KEY", "fake-model", "", "32,000");
  await setup(ui);
  const model = loadConfig().resolve();
  assert.deepEqual(
    [model.id, model.provider.baseUrl, model.contextWindow],
    ["fake-model", server.url, 32_000],
  );
  assert.match(shown(), /1 models available:\n {2}fake-model/);
});

test("setup refuses a pasted key", async (t) => {
  const path = join(temporaryFolder(t), "config.toml");
  setEnv(t, { MODELT_CONFIG: path });
  const { ui } = makeTerminal("mine", "http://127.0.0.1/v1", "sk-abc-123");
  await assert.rejects(setup(ui), /not the key/);
  assert(!existsSync(path));
});

// The keyboard

function makeKeyboard() {
  const raw: boolean[] = [];
  const input: PassThrough & Keyboard = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (on: boolean) => raw.push(on),
  });
  const output = new PassThrough();
  output.resume();
  return { input, raw, reader: openReader(input, output) };
}

test("a pasted text with several lines is one message", async () => {
  const { input, reader, raw } = makeKeyboard();
  const line = reader.read("> ");
  input.write("see: \x1b[200~one\r\n\ttwo\nthree\x1b[201~!\r");
  assert.equal(await line, "see: one\n\ttwo\nthree!");
  assert.deepEqual(raw, [true, false]);
});

test("a paste may arrive in pieces", async () => {
  const { input, reader } = makeKeyboard();
  const line = reader.read("> ");
  for (const piece of ["a\x1b[2", "00~one\n", "two\x1b[20", "1~", "\r"]) {
    input.write(piece);
    await new Promise(setImmediate);
  }
  assert.equal(await line, "aone\ntwo");
});

test("text typed early is kept for the next question", async () => {
  const { input, reader } = makeKeyboard();
  input.write("first\nsecond\n");
  assert.equal(await reader.read("> "), "first");
  assert.equal(await reader.read("> "), "second");
});

test("what was typed early cannot answer a question that needs a fresh answer", async () => {
  const { input, reader } = makeKeyboard();
  input.write("y\ry\r"); // both arrive before the question, the second one in what is left of the first read
  assert.equal(await reader.read("> "), "y");
  input.write("y\r");
  let done = false;
  const line = reader.read("> ", [], true).then((answer) => {
    done = true;
    return answer;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert(!done, "an early key answered the question");
  input.write("n\r");
  assert.equal(await line, "n");
  const stopped = reader.read("> ", [], true);
  input.write("\x03");
  await assert.rejects(stopped, Interrupted);
});

test("a request without 'always' asks for a fresh answer, and does not offer it", async () => {
  const fresh: (boolean | undefined)[] = [];
  const output = new PassThrough();
  let shown = "";
  output.on("data", (data) => {
    shown += data;
  });
  const reader: LineReader = {
    async read(_prompt, _history, isFresh) {
      fresh.push(isFresh);
      return "y";
    },
  };
  const ui = new Terminal(output, reader);
  await ui.ask(REQUEST);
  await ui.ask({ title: "t", detail: "d" });
  assert.deepEqual(fresh, [false, true]);
  await new Promise(setImmediate);
  assert.equal(shown.match(/\[a\]lways/g)?.length, 1);
});

test("editing keys and history work", async () => {
  const { input, reader } = makeKeyboard();
  const UP = "\x1b[A";
  const LEFT = "\x1b[D";
  let line = reader.read("> ", ["newest\nline", "older"]);
  input.write(`${UP}${UP}\r`);
  assert.equal(await line, "older");
  line = reader.read("> ", ["newest\nline"]);
  input.write(`${UP}${LEFT}${LEFT}X\r`);
  assert.equal(await line, "newest\nliXne");
});

test("Ctrl-C and Ctrl-D", async () => {
  const { input, reader, raw } = makeKeyboard();
  let line = reader.read("> ");
  input.write("half\x03");
  await assert.rejects(line, Interrupted);
  line = reader.read("> ");
  input.write("\x04");
  await assert.rejects(line, EndOfInput);
  assert.equal(raw.at(-1), false);
});

test("reads lines from a pipe", async () => {
  const input = new PassThrough();
  const reader = openReader(input, new PassThrough().resume());
  input.end("y\nlast");
  assert.equal(await reader.read("> "), "y");
  assert.equal(await reader.read("> "), "last");
  await assert.rejects(reader.read("> "), EndOfInput);
});
