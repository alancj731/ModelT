#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/** The `modelt` command. */

import { parseArgs } from "node:util";
import { App } from "./app.ts";
import { check } from "./check.ts";
import { ConfigError, dataFolder, loadConfig } from "./config.ts";
import { EndOfInput, openReader } from "./input.ts";
import { setup } from "./setup.ts";
import { Terminal } from "./terminal.ts";
import { Interrupted, messageOf } from "./text.ts";
import { login, logout, status } from "./tools/gmail/login.ts";
import { GoogleSignIn, SignInError } from "./tools/gmail/sign-in.ts";

const USAGE = `\
A small terminal coding agent.

modelt                     start a session in this folder
modelt --resume [id]       continue the last session in this folder
modelt --model <name>      use this model: a configured name, or provider:model-id
modelt setup               choose the model to use
modelt check [name ...]    test that a model works with ModelT
modelt gmail login [file]  sign in to Gmail; the first time with the JSON file of your Google client
modelt gmail login --send  the same, and also allow drafts and sending; ModelT asks about every email
modelt gmail status        say whether Gmail is set up, and whether sending is on
modelt gmail logout        sign out of Gmail`;

class UsageError extends Error {}

function readArguments() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        model: { type: "string" },
        resume: { type: "boolean" },
        send: { type: "boolean" },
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
  const { model, resume, send = false, help, positionals } = readArguments();
  const [first, ...others] = positionals;
  if (help) {
    ui.say(USAGE);
    return 0;
  }
  if (send && (resume || first !== "gmail" || others[0] !== "login")) {
    throw new UsageError("--send only belongs to gmail login");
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
    case "gmail":
      await gmail(ui, others, send);
      return 0;
    default:
      throw new UsageError(`Unknown command: ${first}`);
  }
}

async function gmail(ui: Terminal, [action, ...others]: string[], send: boolean): Promise<void> {
  if (action === undefined) throw new UsageError("gmail needs one of: login, status, logout");
  if (action !== "login" && action !== "status" && action !== "logout") {
    throw new UsageError(`Unknown command: gmail ${action}`);
  }
  if (action === "login" && others.length > 1) throw new UsageError("gmail login takes at most one file");
  if (action !== "login" && others.length > 0) throw new UsageError(`gmail ${action} takes no arguments`);
  const signIn = new GoogleSignIn(dataFolder());
  if (action === "status") return status(ui, signIn);
  if (action === "logout") return logout(ui, signIn);
  const controller = new AbortController();
  const stop = () => {
    ui.interrupted();
    controller.abort();
  };
  process.on("SIGINT", stop);
  try {
    await login(ui, signIn, others[0], { signal: controller.signal, send });
  } finally {
    process.off("SIGINT", stop);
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
  } else if (error instanceof ConfigError || error instanceof SignInError) {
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
