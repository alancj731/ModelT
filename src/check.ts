/** `modelt check`: try out what the agent depends on, against the real model. */

import { connect } from "./api/index.ts";
import { ApiError, type Message, parseArguments, type Reply } from "./api/types.ts";
import type { Model } from "./config.ts";
import type { Terminal } from "./terminal.ts";
import { messageOf } from "./text.ts";
import { defineTool } from "./tools/definitions.ts";

const SILENCE_LIMIT = 90_000; // NVIDIA users report waits of 40 to 60 s when it is busy

const GET_CODE = defineTool("get_code", "Look up the code for a name.", {
  name: ["string", "The name to look up"],
});

export async function check(model: Model, ui: Terminal): Promise<boolean> {
  ui.say(`Checking ${model.id} via ${model.provider.name}`, "bold");
  const client = connect(model, { notify: (text) => ui.notice(text), silenceLimit: SILENCE_LIMIT });
  const { format } = client;
  const code = String(10_000 + Math.floor(Math.random() * 90_000));
  const question = format.user("Use get_code to look up the code for 'alpha', then tell me the code.");
  let asked: Reply | undefined;

  const steps: [string, () => Promise<string>][] = [
    [
      "Streaming reply",
      async () => {
        const reply = await client.reply({ messages: [format.user("Reply with the single word: ready")] });
        if (!reply.text.trim()) throw new ApiError("the reply was empty");
        return reply.usageReported ? "token counts reported" : "no token counts, so sizes will be estimated";
      },
    ],
    [
      "Tool call",
      async () => {
        const reply = await client.reply({ messages: [question], tools: [GET_CODE] });
        const [call, ...others] = reply.calls;
        if (!call || others.length > 0 || call.name !== "get_code") {
          const got = reply.text.slice(0, 200) || JSON.stringify(reply.calls);
          throw new ApiError(`expected one get_code call, got: ${got}`);
        }
        let args: Record<string, unknown>;
        try {
          args = parseArguments(call.arguments);
        } catch (error) {
          throw new ApiError(`the arguments were not valid JSON: ${messageOf(error)}`);
        }
        if (!String(args.name).includes("alpha")) {
          throw new ApiError(`unexpected arguments: ${JSON.stringify(args)}`);
        }
        asked = reply;
        return JSON.stringify(args);
      },
    ],
    [
      "Tool result",
      async () => {
        const id = asked?.calls[0]?.id ?? "";
        const messages: Message[] = [question, asked?.message ?? question, format.toolResult(id, code)];
        const { text } = await client.reply({ messages, tools: [GET_CODE] });
        if (!text.replaceAll(",", "").includes(code)) {
          throw new ApiError(
            `the reply did not contain the tool's answer: ${JSON.stringify(text.slice(0, 200))}`,
          );
        }
        return "used the tool's answer";
      },
    ],
  ];

  for (const [label, step] of steps) {
    const started = performance.now();
    ui.waiting(label.toLowerCase());
    try {
      const detail = await step();
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      ui.say(`✓ ${label}: ${detail} (${seconds}s)`, "green");
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      ui.error(`✗ ${label}: ${error.message}`);
      return false;
    }
  }
  ui.say("This model works with ModelT.");
  return true;
}
