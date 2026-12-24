import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openaiFormat } from "../src/api/openai.ts";
import { cutPoint } from "../src/compaction.ts";
import { addModel, apiKey, BUILTIN, ConfigError, loadConfig, parseConfig } from "../src/config.ts";
import { History } from "../src/history.ts";
import { MemoryStore } from "../src/memory.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { findSession, repair, Session, type SessionStart } from "../src/session.ts";
import { offeredTools } from "../src/tools/index.ts";
import { assertValidHistory, makeWorkspace, temporaryFolder } from "./helpers.ts";

const { user, toolResult } = openaiFormat;

function reply(...ids: string[]) {
  const tool_calls = ids.map((id) => ({
    id,
    type: "function",
    function: { name: "bash", arguments: "{}" },
  }));
  return { role: "assistant", content: "", tool_calls };
}
const result = (id: string) => toolResult(id, "r".repeat(400));

function startIn(cwd: string): SessionStart {
  return {
    cwd,
    apiFormat: "openai",
    model: "kimi",
    date: "2026-01-01",
    system: "SYSTEM",
    tools: offeredTools(false),
  };
}

test("memory search finds words, stems and languages without spaces", (t) => {
  const { memory } = makeWorkspace(t);
  memory.save("Jobs run on PostgreSQL, not MySQL");
  memory.save("The user prefers tabs", true);
  assert.match(memory.search("postgresql database")[0]?.text ?? "", /PostgreSQL/);
  assert.equal(memory.search("prefer")[0]?.text, "The user prefers tabs");
  for (const odd of ['"', "a AND", "NEAR(", "text:x*", "don't", "", "-", "(tabs"]) memory.search(odd);
  assert.equal(memory.search("(tabs").length, 1);
  memory.save("数据库使用端口五四三二");
  assert.match(memory.search("端口")[0]?.text ?? "", /端口/);
});

test("a memory belongs to a project", (t) => {
  const { memory, folder } = makeWorkspace(t);
  const here = memory.save("only here");
  memory.save("all over", true);
  const other = new MemoryStore(join(folder, "memory.db"), join(folder, "other"));
  t.after(() => other.close());
  assert.deepEqual(
    other.recent().map((m) => m.text),
    ["all over"],
  );
  assert.deepEqual(other.search("only here"), []);
  assert(!other.forget(here.id));
  assert(memory.forget(here.id));
  assert.deepEqual(
    memory.recent().map((m) => m.text),
    ["all over"],
  );
});

test("resuming finds this folder's session and survives a crash", (t) => {
  const { folder, project } = makeWorkspace(t);
  const sessions = join(folder, "sessions");
  const session = new Session(sessions, startIn(project));
  session.add(user("hi"));
  session.model = "glm";
  session.add(reply("a", "b"));
  session.add(result("a"));
  appendFileSync(session.path, '{"type": "message", "mess');
  new Session(sessions, startIn(folder)).add(user("another folder"));

  assert.equal(findSession(sessions, project), session.path);
  assert.equal(findSession(sessions, project, "nope"), undefined);
  assert.equal(statSync(session.path).mode & 0o077, 0);
  const loaded = Session.load(session.path);
  assertValidHistory(openaiFormat, loaded.messages);
  assert.equal(loaded.messages.length, 4);
  assert.deepEqual([loaded.model, loaded.start], ["glm", startIn(project)]);
  loaded.add(user("next"));
  assert.equal(Session.load(session.path).messages.at(-1)?.content, "next");
});

test("finds a session whose first line is very long", (t) => {
  const { folder, project } = makeWorkspace(t);
  const session = new Session(folder, { ...startIn(project), system: "é".repeat(100_000) });
  session.add(user("hi"));
  assert.equal(findSession(folder, project), session.path);
});

test("repair drops stray results", () => {
  const messages = [result("x"), reply("a"), user("u"), result("a")];
  assertValidHistory(openaiFormat, repair(openaiFormat, messages));
});

test("a cut never splits calls from results", () => {
  const messages = [
    user("q".repeat(400)),
    reply("a", "b"),
    result("a"),
    result("b"),
    reply("c"),
    result("c"),
  ];
  for (let keep = 0; keep < 1200; keep += 50) {
    assertValidHistory(openaiFormat, messages.slice(cutPoint(openaiFormat, messages, keep)));
  }
});

test("config models and shorthand", () => {
  const config = parseConfig(BUILTIN);
  assert.equal(config.resolve().id, "nvidia/nemotron-3.5-super-vl-120b-a12b");
  assert.equal(config.resolve("kimi").id, "moonshotai/kimi-k3.1-pro");
  assert.equal(config.resolve("nvidia:z-ai/glm-5.3-flash").id, "z-ai/glm-5.3-flash");
  assert.throws(() => config.resolve("nope"), /Unknown model/);
  assert.throws(() => config.resolve("nvidia:"), /Unknown model/);
});

test("config mistakes are explained", () => {
  const wrong: [string, RegExp][] = [
    ["x = ", /./],
    ["[models]", /no models/],
    ['[models.a]\nprovider = "p"\nid = "x"', /provider 'p', which is not configured/],
    [BUILTIN.replace("base_url", "bsae_url"), /missing base_url/],
    [BUILTIN.replace("max_tokens = 16384", 'max_tokens = "many"'), /max_tokens must be a whole number/],
    [`${BUILTIN}\nmax_tokenz = 5\n`, /models\.kimi has an unknown setting: max_tokenz/],
    [BUILTIN.replace("base_url", 'api_format = "soap"\nbase_url'), /api_format must be one of/],
  ];
  for (const [text, message] of wrong) {
    assert.throws(
      () => parseConfig(text),
      (e) => e instanceof ConfigError && message.test(e.message),
      text,
    );
  }
});

test("the example config is valid", () => {
  loadConfig(join(import.meta.dirname, "../config.example.toml"));
});

test("adding a model keeps the rest of the file", (t) => {
  const path = join(temporaryFolder(t), "c", "config.toml");
  const provider = {
    name: "ollama",
    apiFormat: "openai",
    baseUrl: "http://localhost:11434/v1",
  } as const;
  const add = (name: string) => addModel(path, { provider, name, id: name, contextWindow: 32_000 });
  add("qwen3:8b");
  writeFileSync(path, `# my note\n${readFileSync(path, "utf8")}`);
  add("other");
  const config = loadConfig(path);
  assert.equal(config.defaultModel, "other");
  assert.equal(apiKey(config.resolve("qwen3:8b").provider), undefined);
  assert(config.models.has("kimi"));
  assert(readFileSync(path, "utf8").startsWith("# my note"));
  assert.throws(() => add("other"), /already/);
});

test("the system prompt includes project instructions", (t) => {
  const { project } = makeWorkspace(t);
  writeFileSync(join(project, "AGENTS.md"), "Always use tabs.");
  const prompt = buildSystemPrompt(project, ["[1] a memory"]);
  assert.match(prompt, /Always use tabs\./);
  assert.match(prompt, /a memory/);
});

test("history keeps messages with several lines, newest first", (t) => {
  const folder = temporaryFolder(t);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "history");
  const history = new History(path);
  for (const text of ["one", "two\nlines", "two\nlines", ""]) history.add(text);
  assert.deepEqual(new History(path).entries, ["two\nlines", "one"]);
  assert.equal(statSync(path).mode & 0o077, 0);
});

test("reads Claude settings, and only where they mean something", () => {
  const config = (provider: string, model: string) =>
    parseConfig(`[providers.p]\n${provider}\n[models.m]\nprovider = "p"\nid = "x"\n${model}`).resolve();
  const model = config('api_format = "anthropic"', 'effort = "max"');
  assert.deepEqual([model.provider.baseUrl, model.effort], ["https://api.anthropic.com", "max"]);
  assert.throws(() => config('api_format = "anthropic"', 'effort = "huge"'), /effort must be one of: low/);
  assert.throws(() => config('api_format = "gemini"', ""), /api_format must be one of: openai, anthropic/);
  assert.throws(() => config('base_url = "u"', 'effort = "max"'), /unknown setting: effort/);
  assert.throws(
    () => config('api_format = "anthropic"', "send_reasoning = false"),
    /unknown setting: send_reasoning/,
  );
});
