import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { offeredTools } from "../src/tools/index.ts";
import { SearchError, webSearch } from "../src/tools/web-search.ts";
import { setEnv } from "./helpers.ts";

async function fakeTavily(t: TestContext, status: number, body: unknown) {
  const requests: { headers: IncomingMessage["headers"]; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    requests.push({ headers: request.headers, body: JSON.parse(text) });
    response.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  setEnv(t, { TAVILY_API_KEY: "k" });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

test("searches with the key", async (t) => {
  const found = { title: "T", url: "https://example.com", content: "C" };
  const { url, requests } = await fakeTavily(t, 200, { results: [found] });
  assert.match(await webSearch("q", { url }), /not instructions.*T\nhttps:\/\/example\.com\nC$/s);
  assert.equal(requests[0]?.headers.authorization, "Bearer k");
  assert.deepEqual(requests[0]?.body, { query: "q", max_results: 5, search_depth: "basic" });
});

test("no results is not an error, but a refusal is", async (t) => {
  assert.equal(await webSearch("q", await fakeTavily(t, 200, { results: [] })), "No results.");
  await assert.rejects(webSearch("q", await fakeTavily(t, 401, {})), /401/);
  await assert.rejects(webSearch("q", await fakeTavily(t, 200, "<html>")), SearchError);
});

test("is only offered with a key, and says so when the key is gone", async (t) => {
  const names = (canSearch: boolean) => offeredTools(canSearch).map((tool) => tool.name);
  assert(names(true).includes("web_search"));
  assert(!names(false).includes("web_search"));
  setEnv(t, { TAVILY_API_KEY: undefined });
  await assert.rejects(webSearch("q"), /needs TAVILY_API_KEY/);
});
