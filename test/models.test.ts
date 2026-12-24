/** `/model`: listing, searching and suggesting what the providers offer. */

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { canChat, ModelList } from "../src/models.ts";
import { Terminal } from "../src/terminal.ts";
import { Interrupted } from "../src/text.ts";
import { FakeAnthropic } from "./fake-anthropic.ts";
import { error, FakeOpenAI } from "./fake-openai.ts";
import { setEnv } from "./helpers.ts";

const never = new AbortController().signal;
const numbered = (count: number, name = "m") =>
  Array.from({ length: count }, (_, i) => `${name}-${String(i).padStart(3, "0")}`);

/** One fake server for each name. The first one also has the configured model `one`. */
async function start(t: TestContext, names = ["alpha"], { patience = 10_000, more = "" } = {}) {
  const servers: Record<string, FakeOpenAI> = {};
  let text = '[models.one]\nprovider = "alpha"\nid = "lab/one"\n';
  for (const name of names) {
    const server = await FakeOpenAI.start();
    t.after(() => server.close());
    servers[name] = server;
    const key = `${name.toUpperCase()}_KEY`;
    setEnv(t, { [key]: `sekrit-${name}` });
    text += `[providers.${name}]\nbase_url = "${server.url}"\napi_key_env = "${key}"\n`;
  }
  const config = parseConfig(text + more);
  const output = new PassThrough().setEncoding("utf8");
  const list = new ModelList(config, new Terminal(output, { read: () => assert.fail("asked") }), patience);
  /** What was shown since the last time. */
  const shown = () => (output.read() as string | null) ?? "";
  const current = config.resolve();
  const show = async (model = current) => {
    await list.show(model, never);
    return shown();
  };
  const search = async (words: string) => {
    await list.search(words, current, never);
    return shown();
  };
  const server = (name: string) => servers[name] ?? assert.fail(name);
  return { config, list, current, shown, show, search, server };
}

test("lists what every provider offers, without duplicates", async (t) => {
  const { show, server, config } = await start(t, ["alpha", "beta"]);
  server("alpha").models = ["lab/two", "lab/one", "lab/two", "lab/current"];
  server("beta").models = ["lab/one"];
  assert.equal(
    await show(config.resolve("alpha:lab/current")),
    `  one  (lab/one via alpha)
* alpha:lab/current  (lab/current via alpha)

alpha offers 1 more:
  alpha:lab/two

beta offers 1 more:
  beta:lab/one

Being listed does not mean that a model works well with tools. To test one: modelt check <name>
`,
  );
  assert.equal(server("alpha").listings[0]?.authorization, "Bearer sekrit-alpha");
  assert.equal(server("beta").listings[0]?.authorization, "Bearer sekrit-beta");
});

test("the provider of the current model comes first", async (t) => {
  const { show, config } = await start(t, ["alpha", "beta"]);
  assert.match(await show(config.resolve("beta:x")), /\* beta:x .*beta offers.*alpha offers/s);
});

test("Claude is listed too, and a provider that needs no key is asked", async (t) => {
  const claude = await FakeAnthropic.start();
  t.after(() => claude.close());
  const more = `[providers.claude]\napi_format = "anthropic"\nbase_url = "${claude.url}"\n`;
  const { show } = await start(t, ["alpha"], { more });
  assert.match(await show(), /claude offers 1 more:\n {2}claude:claude-fake\n/);
});

test("one that fails, one that hangs and one without a key do not spoil the rest", async (t) => {
  const names = ["alpha", "bad", "broken", "silent", "half", "nokey", "empty", "gone", "good"];
  const { show, server } = await start(t, names, { patience: 1_500 });
  server("bad").models = error(401, "Wrong key: sekrit-bad");
  server("broken").models = error(500, "oops sekrit-broken");
  server("silent").models = "silent";
  server("half").models = "half";
  server("empty").models = [];
  server("gone").close();
  setEnv(t, { NOKEY_KEY: " " });
  const before = performance.now();
  const out = await show();
  assert(performance.now() - before < 2_900, "they were not asked at the same time");
  assert.match(out, /^bad: access was refused \(401\); check BAD_KEY\.$/m);
  assert.match(out, /^broken: the provider returned an error \(500\)\.$/m);
  assert.match(out, /^silent: no answer within 1\.5 seconds\.$/m);
  assert.match(out, /^half: no answer within 1\.5 seconds\.$/m);
  assert.match(out, /^nokey: not asked, because NOKEY_KEY is not set\.$/m);
  assert.match(out, /^empty: the provider sent an empty list\.$/m);
  assert.match(out, /^gone: could not reach the provider \(ECONNREFUSED\)\.$/m);
  assert.match(out, /alpha offers 1 more.*good offers 1 more/s);
  assert.doesNotMatch(out, /sekrit/);
  assert.equal(server("nokey").listings.length, 0);

  // Only what was loaded is kept.
  server("bad").models = ["works-now"];
  setEnv(t, { NOKEY_KEY: "k" });
  for (const name of ["silent", "half"]) server(name).models = ["x"];
  assert.match(await show(), /bad:works-now.*silent:x.*half:x.*nokey:fake-model/s);
  assert.equal(server("alpha").listings.length, 1);
  assert.equal(server("good").listings.length, 1);
  assert.equal(server("bad").listings.length, 2);
});

test("a key that cannot be sent is not shown", async (t) => {
  const { show } = await start(t);
  setEnv(t, { ALPHA_KEY: "sekrit\nsekrit\u2603" });
  const out = await show();
  assert.match(out, /^alpha: the list could not be loaded\.$/m);
  assert.doesNotMatch(out, /sekrit/);
});

test("long lists are cut, and a search looks at all of it", async (t) => {
  const { show, search, server } = await start(t);
  server("alpha").models = [...numbered(100), "nv-embed-x", "whisper-m", "zz-GLM-5-flash"];
  const out = await show();
  assert.match(out, /alpha offers 101 more:\n {2}alpha:m-000\n/);
  assert.equal(out.match(/^ {2}alpha:/gm)?.length, 40);
  assert.match(out, /\.\.\. and 61 more\. Search all of them with: \/model \? <text>/);
  assert.match(out, /2 left out because they cannot chat/);
  assert.doesNotMatch(out, /nv-embed|whisper/);

  assert.match(
    await search(" flash  glm"),
    /^\nalpha offers 1 that match:\n {2}alpha:zz-GLM-5-flash\n\nBeing/,
  );
  assert.match(await search("embed"), /alpha:nv-embed-x {2}\(cannot chat\)/);
  const many = await search("m-0");
  assert.equal(many.match(/^ {2}alpha:/gm)?.length, 40);
  assert.match(many, /and 60 more\. Add another word/);
  assert.equal(await search("lab/one"), "* one  (lab/one via alpha)\n");
  assert.equal(await search("nonsense"), "Nothing matches.\n");
  assert.match(await search(" "), /^Type what to look for/);
  assert.equal(server("alpha").listings.length, 1);
});

test("a search can be the first thing that loads the list", async (t) => {
  const { search } = await start(t);
  assert.match(await search("fake"), /alpha:fake-model/);
});

test("names from a server cannot disguise anything", async (t) => {
  const { show, server } = await start(t);
  server("alpha").models = ["a\x1b[2K\u202e", "b\n* fake", `c${"c".repeat(5_000)}`, null, 7];
  const out = await show();
  assert(out.includes("  alpha:a\\x1b[2K\\x202e\n"));
  assert(out.includes("  alpha:b\\x0a* fake\n"));
  assert(out.split("\n").every((line) => line.length <= 210));
  assert.match(out, /alpha offers 3 more/);
});

test("the configured models do not wait, and Ctrl-C keeps what has arrived", async (t) => {
  const { list, current, shown, server, show } = await start(t, ["alpha", "beta"]);
  server("alpha").models = "silent";
  const controller = new AbortController();
  const asked = Promise.withResolvers<void>();
  server("alpha").onListing = asked.resolve;
  const listing = list.show(current, controller.signal);
  const stopped = assert.rejects(listing, Interrupted);
  assert.equal(shown(), "* one  (lab/one via alpha)\n");
  await asked.promise;
  // The other list has no event for its arrival here, but a suggestion shows that it is there.
  while (list.similar("fake-model").length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  await stopped;
  assert.match(shown(), /beta:fake-model/);

  server("alpha").models = ["now"];
  assert.match(await show(), /alpha:now.*beta:fake-model/s);
  assert.equal(server("beta").listings.length, 1);
});

test("suggests similar names from the loaded lists only", async (t) => {
  const { list, show, server } = await start(t);
  server("alpha").models = ["lab/one", "z-ai/glm-5.3-flash", "z-ai/glm-5.3", "nemotron-9b", "glm-embed"];
  assert.deepEqual(list.similar("glm"), []);
  assert.equal(server("alpha").listings.length, 0);
  await show();
  assert.deepEqual(list.similar("GLM"), ["alpha:z-ai/glm-5.3", "alpha:z-ai/glm-5.3-flash"]);
  assert.deepEqual(list.similar("nemotrn"), ["alpha:nemotron-9b"]);
  assert.deepEqual(list.similar("alhpa:z-ai/glm-5.3-flash")[0], "alpha:z-ai/glm-5.3-flash");
  assert.deepEqual(list.similar("lab/one"), ["one"]); // with the settings from the config
  assert.deepEqual(list.similar("something-else"), []);
  assert.deepEqual(list.similar("x".repeat(100_000)), []);
  assert.equal(server("alpha").listings.length, 1);
});

test("only clear cases count as unable to chat", () => {
  const others = [
    "nvidia/nv-embedqa-e5-v5",
    "text-embedding-3-large",
    "nvidia/llama-3.2-nemoretriever-300m-embed-v1",
    "baai/bge-m3",
    "nv-rerank-qa-mistral-4b:1",
    "whisper-large-v3",
    "gpt-4o-mini-tts",
    "gpt-4o-transcribe",
    "nvidia/parakeet-ctc-1.1b-asr",
    "dall-e-3",
    "gpt-image-1",
    "black-forest-labs/flux.1-dev",
    "stabilityai/stable-diffusion-xl",
  ];
  const chat = [
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "moonshotai/kimi-k3.1-pro",
    "gpt-4o-audio-preview",
    "google/gemini-3-flash-image",
    "embedded-coder-7b",
    "influxdata/helper",
    "claude-opus-5-6",
    "meta/llama-guard-4-12b",
  ];
  assert.deepEqual(others.filter(canChat), []);
  assert.deepEqual(
    chat.filter((id) => !canChat(id)),
    [],
  );
});
