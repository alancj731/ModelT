/** Runs the real `modelt` command against a fake server, with its input coming from a pipe. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { findSession } from "../src/session.ts";
import { call, FakeOpenAI, text, tools } from "./fake-openai.ts";
import { temporaryFolder } from "./helpers.ts";

const CLI = join(import.meta.dirname, "../src/cli.ts");

async function start(t: TestContext) {
  const server = await FakeOpenAI.start();
  t.after(() => server.close());
  const folder = temporaryFolder(t);
  const project = join(folder, "project");
  mkdirSync(project);
  const config = join(folder, "config.toml");
  writeFileSync(
    config,
    `default_model = "one"
[providers.fake]
base_url = "${server.url}"
api_key_env = "FAKE_KEY"
[models.one]
provider = "fake"
id = "model-one"
[models.two]
provider = "fake"
id = "model-two"
`,
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: folder,
    MODELT_CONFIG: config,
    XDG_DATA_HOME: join(folder, "data"),
    FAKE_KEY: "sekrit",
  };
  const sessions = join(folder, "data/modelt/sessions");
  const modelt = (args: string[], ...lines: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(CLI, args, { cwd: project, env });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (data) => {
          out += data;
        });
      }
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
      child.stdin.end(lines.map((line) => `${line}\n`).join(""));
    });
  return { server, project, env, sessions, modelt };
}

const lastMessage = (server: FakeOpenAI) => server.requests.at(-1).messages.at(-1).content;

test("a whole session: tools, approval, own commands and resuming", async (t) => {
  const { server, project, modelt } = await start(t);
  server.replies = [
    tools([call("bash", { command: "echo made > file; echo key=$FAKE_KEY" })]),
    text("Made it."),
    text("Hello again."),
  ];
  const first = await modelt([], "make a file", "y", "!cat file", "/exit");
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Made it\./);
  assert.equal(readFileSync(join(project, "file"), "utf8"), "made\n");
  assert.equal(server.requests[0].model, "model-one");
  assert.match(lastMessage(server), /^key=\n/);

  const second = await modelt(["--resume"], "hi");
  assert.match(second.out, /Resumed a session with 5 messages/);
  assert.match(second.out, /Hello again/);
  assert.match(lastMessage(server), /I ran `cat file` myself\. Output:\nmade\n.*\n\nhi$/s);
});

test("the start of a session never changes", async (t) => {
  const { server, project, modelt, env, sessions } = await start(t);
  writeFileSync(join(project, "AGENTS.md"), "Rule one.");
  server.replies = [
    tools([call("save_memory", { text: "The user likes tea" })]),
    text("a"),
    text("b"),
    text("c"),
    text("d"),
  ];
  await modelt([], "remember that I like tea");
  await modelt([], "hi", "/forget 1", "what do I like?");
  const [before, after] = server.requests.slice(2);
  assert.match(before.messages[0].content, /likes tea/);
  assert.deepEqual(after.messages[0], before.messages[0]);
  assert.match(lastMessage(server), /deleted memory \[1\].*\n\nwhat do I like\?$/s);
  assert.doesNotMatch(lastMessage(server), /tea/);

  // New rules, a new tool and another day must not change a session that is resumed.
  writeFileSync(join(project, "AGENTS.md"), "Rule two.");
  env.TAVILY_API_KEY = "k";
  const path = findSession(sessions, project) ?? "";
  writeFileSync(path, readFileSync(path, "utf8").replace(/"date":"[\d-]+"/, '"date":"2020-01-01"'));
  await modelt(["--resume"], "and now?");
  const resumed = server.requests.at(-1);
  assert.deepEqual(resumed.messages.slice(0, after.messages.length), after.messages);
  assert.deepEqual(resumed.tools, after.tools);
  assert.match(lastMessage(server), /The date is now \d{4}-\d\d-\d\d\.\n\nand now\?$/);
});

test("a memory deleted before the first message is left out completely", async (t) => {
  const { server, modelt } = await start(t);
  server.replies = [tools([call("save_memory", { text: "The user likes tea" })]), text("a"), text("b")];
  await modelt([], "remember that I like tea");
  await modelt([], "/forget 1", "hi");
  assert.equal(server.requests.at(-1).messages.length, 2);
  assert.doesNotMatch(JSON.stringify(server.requests.at(-1).messages), /likes tea/);
});

test("switching models keeps the session, and resuming uses the last one", async (t) => {
  const { server, modelt, sessions } = await start(t);
  server.replies = [text("a"), text("b"), text("c"), text("d")];
  const { out } = await modelt([], "hi", "/model two", "hi", "/model nope", "/model");
  assert.match(out, /Unknown model 'nope'/);
  assert.match(out, /\* two {2}\(model-two via fake\)/);
  await modelt(["--resume"], "hi");
  await modelt(["--resume", "--model", "one"], "hi");
  assert.deepEqual(
    server.requests.map((r) => r.model),
    ["model-one", "model-two", "model-two", "model-one"],
  );
  assert.equal(server.requests.at(-1).messages.length, 8);
  assert.equal(readdirSync(sessions).length, 1);
});

test("mistakes on the command line are explained", async (t) => {
  const { modelt, env } = await start(t);
  const cases: [string[], number, RegExp][] = [
    [["--help"], 0, /modelt --resume \[id\]/],
    [["fly"], 2, /Unknown command: fly/],
    [["--fly"], 2, /fly/],
    [["--resume"], 1, /No saved session/],
    [["--model", "nope"], 1, /Unknown model 'nope'/],
  ];
  for (const [args, code, message] of cases) {
    const result = await modelt(args);
    assert.equal(result.code, code, result.out);
    assert.match(result.out, message);
    assert.doesNotMatch(result.out, /Warning/);
  }
  delete env.FAKE_KEY;
  assert.match((await modelt([])).out, /No API key for 'fake'.*export FAKE_KEY/s);
});
