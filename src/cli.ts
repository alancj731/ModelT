#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/** The `modelt` command. */

import { parseArgs } from "node:util";
import { App } from "./app.ts";
import { check } from "./check.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { EndOfInput, openReader } from "./input.ts";
import { setup } from "./setup.ts";
import { Terminal } from "./terminal.ts";
import { Interrupted, messageOf } from "./text.ts";

const USAGE = `\
A small terminal coding agent.

modelt                     start a session in this folder
modelt --resume [id]       continue the last session in this folder
modelt --model <name>      use this model: a configured name, or provider:model-id
modelt setup               choose the model to use
modelt check [name ...]    test that a model works with ModelT`;

class UsageError extends Error {}

function readArguments() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        model: { type: "string" },
        resume: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    return { ...values, positionals };
  } catch (error) {
    throw new UsageError(messageOf(error));
  }
}

/** Returns the exit code. */
async function main(ui: Terminal): Promise<number> {
  const { model, resume, help, positionals } = readArguments();
  const [first, ...others] = positionals;
  if (help) {
    ui.say(USAGE);
    return 0;
  }
  if (resume) {
    if (others.length > 0) throw new UsageError("--resume takes at most one session id");
    await new App({ config: loadConfig(), ui, model, resume: first ?? "" }).run();
    return 0;
  }
  switch (first) {
    case undefined:
      await new App({ config: loadConfig(), ui, model }).run();
      return 0;
    case "setup":
      if (others.length > 0) throw new UsageError("setup takes no arguments");
      await setup(ui);
      return 0;
    case "check": {
      const config = loadConfig();
      const names = others.length > 0 ? others : [model];
      const models = names.map((name) => config.resolve(name));
      const working: string[] = [];
      for (const m of models) if (await check(m, ui)) working.push(m.name);
      if (models.length > 1) ui.say(`Working: ${working.join(", ") || "none"}`, "bold");
      return working.length > 0 ? 0 : 1;
    }
    default:
      throw new UsageError(`Unknown command: ${first}`);
  }
}

const ui = new Terminal(process.stdout, openReader(process.stdin, process.stdout));
try {
  process.exitCode = await main(ui);
} catch (error) {
  if (error instanceof UsageError) {
    ui.error(error.message);
    ui.say(USAGE);
    process.exitCode = 2;
  } else if (error instanceof ConfigError) {
    ui.error(error.message);
    process.exitCode = 1;
  } else if (error instanceof Interrupted || error instanceof EndOfInput) {
    ui.endReply();
    process.exitCode = 130;
  } else {
    ui.endReply();
    throw error;
  }
}
