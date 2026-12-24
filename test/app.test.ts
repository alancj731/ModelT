/** Runs the real `modelt` command against a fake server, with its input coming from a pipe. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { findSession } from "../src/session.ts";
import { FakeAnthropic, reply, say, thinking, use } from "./fake-anthropic.ts";
import { call, error, FakeOpenAI, text, tools } from "./fake-openai.ts";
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

test("listing models asks once, suggests names, and leaves the session alone", async (t) => {
  const { server, modelt, sessions } = await start(t);
  server.models = ["model-one", "lab/glm-5", "text-embedding-3"];
  server.replies = [text("a"), text("b")];
  const lines = ["/help", "hi", "/model glm-5", "/model", "/model ? embed", "/model glm-5", "/model", "hi"];
  const { out } = await modelt([], ...lines);
  assert.match(out, /\/model \? <text> search/);
  assert.match(
    out,
    /\* one {2}\(model-one via fake\)\n {2}two .*\n\nfake offers 1 more:\n {2}fake:lab\/glm-5\n/,
  );
  assert.match(out, /fake:text-embedding-3 {2}\(cannot chat\)/);
  assert.equal(out.match(/Unknown model 'glm-5'/g)?.length, 2);
  assert.equal(out.match(/Similar: fake:lab\/glm-5$/gm)?.length, 1); // not before the list was loaded
  assert.equal(server.listings.length, 1);
  assert.doesNotMatch(out, /sekrit/);

  // The model sees nothing of it, and the session file does not either.
  assert.equal(server.requests.length, 2);
  assert.deepEqual(
    server.requests[1].messages.slice(1).map((m: { content: string }) => m.content),
    ["hi", "a", "hi"],
  );
  const [file = ""] = readdirSync(sessions);
  assert.doesNotMatch(readFileSync(join(sessions, file), "utf8"), /glm-5|embedding/);
});

test("Ctrl-C stops loading the models, but not the session", async (t) => {
  const { server, project, env } = await start(t);
  server.models = "silent";
  server.replies = [text("still here")];
  const child = spawn(CLI, [], { cwd: project, env });
  t.after(() => child.kill("SIGKILL"));
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (data) => {
    out += data;
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  const asked = new Promise<void>((resolve) => {
    server.onListing = resolve;
  });
  child.stdin.write("/model\n");
  await asked;
  child.kill("SIGINT");
  child.stdin.end("hi\n");
  assert.equal(await closed, 0, out);
  assert.match(out, /\* one .*Stopped\..*still here/s);
  assert.doesNotMatch(out, /no answer within/);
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

/** Adds a Claude model to the config of `start`. */
async function withClaude(t: TestContext) {
  const app = await start(t);
  const claude = await FakeAnthropic.start();
  t.after(() => claude.close());
  appendFileSync(
    app.env.MODELT_CONFIG ?? "",
    `[providers.claude]
api_format = "anthropic"
base_url = "${claude.url}"
[models.claude]
provider = "claude"
id = "claude-fake"
effort = "low"
[models.other-claude]
provider = "claude"
id = "claude-other"
`,
  );
  return { ...app, claude };
}

test("switching to another API format can take a summary along", async (t) => {
  const { server, claude, modelt, sessions } = await withClaude(t);
  server.replies = [text("a"), text("THE SUMMARY")];
  claude.replies = [reply([thinking(), say("b")]), reply([thinking(), say("c")]), reply([say("d")])];
  const { out } = await modelt([], "hi", "/model claude", "y", "go on", "/model other-claude", "and on");
  assert.match(out, /needs a new session.*modelt --resume \d+/s);
  assert.equal(readdirSync(sessions).length, 2);
  const [first] = claude.requests;
  assert.match(first.messages[0].content[0].text, /^Summary of the conversation.*THE SUMMARY$/s);
  assert.equal(first.messages[0].content[1].text, "go on");
  assert.equal(first.output_config.effort, "low");
  assert.equal(claude.requests[1].model, "claude-other"); // the same format, so the same session

  const resumed = await modelt(["--resume"], "more");
  assert.match(resumed.out, /claude-other via claude/);
  assert.match(resumed.out, /Resumed a session with 5 messages/);
  const wrong = await modelt(["--resume", "--model", "one"]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /uses the anthropic API format, but one uses openai/);

  // The old session is still there.
  const id = out.match(/modelt --resume (\S+)/)?.[1] ?? "";
  server.replies = [text("back")];
  assert.match((await modelt(["--resume", id], "hello")).out, /model-one via fake.*back/s);
});

test("switching without a summary, or when it fails, starts empty", async (t) => {
  const { server, claude, modelt } = await withClaude(t);
  server.replies = [text("a"), text("a"), error(400, "no")];
  claude.replies = [reply([say("b")]), reply([say("b")])];
  await modelt([], "hi", "/model claude", "n", "go on");
  const { out } = await modelt([], "hi", "/model claude", "y", "go on");
  assert.match(out, /Could not summarize, so the new session starts empty/);
  for (const request of claude.requests) {
    assert.deepEqual(request.messages, [{ role: "user", content: [{ type: "text", text: "go on" }] }]);
  }
});

test("commands cannot see the Claude key", async (t) => {
  const { claude, modelt, env } = await withClaude(t);
  Object.assign(env, { ANTHROPIC_API_KEY: "sekrit", ANTHROPIC_AUTH_TOKEN: "sekrit" });
  claude.replies = [reply([say("ok")])];
  await modelt(["--model", "claude"], "!echo key=$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN.", "hi");
  assert.match(claude.requests[0].messages[0].content[0].text, /key=\.\n?/);
});

test("check and setup work with Claude", async (t) => {
  const { claude, modelt, env, project } = await withClaude(t);
  claude.replies = [
    reply([say("ready")]),
    reply([thinking(), use("get_code", { name: "alpha" })]),
    (request) => reply([say(`It is ${request.messages.at(-1).content[0].content}.`)]),
  ];
  const checked = await modelt(["check", "claude"]);
  assert.equal(checked.code, 0, checked.out);
  assert.match(checked.out, /This model works with ModelT/);

  env.MODELT_CONFIG = join(project, "new.toml");
  env.ANTHROPIC_API_KEY = "k";
  // The provider is left at api.anthropic.com, so make sure that nothing can reach it.
  env.NODE_OPTIONS = `--import=${join(project, "offline.mjs")}`;
  writeFileSync(
    join(project, "offline.mjs"),
    'globalThis.fetch = async () => { throw new TypeError("fetch failed"); };',
  );
  const { out, code } = await modelt(["setup"], "anthropic", "", "", "");
  assert.equal(code, 0, out);
  const written = readFileSync(env.MODELT_CONFIG, "utf8");
  assert.match(written, /^default_model = "claude-opus-5-6"$/m);
  assert.match(written, /api_format = "anthropic"\nbase_url = "https:\/\/api\.anthropic\.com"/);
  assert.match(written, /id = "claude-opus-5-6"\ncontext_window = 200000/);
  assert.doesNotMatch(written, /api_key_env = "ANTHROPIC/);
});
