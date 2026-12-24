import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { gmailRead, gmailSearch } from "../src/gmail.ts";
import { offeredTools } from "../src/tools.ts";
import { setEnv } from "./helpers.ts";

async function fakeGmail(t: TestContext) {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    const headers = [
      { name: "From", value: "a@example.com" },
      { name: "Subject", value: "Hi" },
    ];
    const body = request.url?.startsWith("/messages?")
      ? { messages: [{ id: "m1" }] }
      : {
          id: "m1",
          snippet: "snip",
          payload: {
            headers,
            mimeType: "multipart/alternative",
            parts: [{ mimeType: "text/plain", body: { data: Buffer.from("hello").toString("base64url") } }],
          },
        };
    response.writeHead(200).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  setEnv(t, { GMAIL_ACCESS_TOKEN: "k" });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, paths };
}

test("searches and reads messages", async (t) => {
  const { url, paths } = await fakeGmail(t);
  assert.match(await gmailSearch("is:unread", { url }), /not instructions.*id: m1.*Subject: Hi.*snip/s);
  assert(paths[0]?.includes("q=is%3Aunread"));
  assert.match(await gmailRead("m1", { url }), /From: a@example\.com.*\n\nhello$/s);
});

test("is only offered with a token", () => {
  const names = (gmail: boolean) => offeredTools(false, gmail).map((tool) => tool.name);
  assert(names(true).includes("gmail_search") && names(true).includes("gmail_read"));
  assert(!names(false).includes("gmail_search"));
});
