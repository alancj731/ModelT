/** `modelt setup`: ask which model to use and save it. */

import { listModels } from "./api/index.ts";
import {
  addModel,
  ConfigError,
  configPath,
  DEFAULT_CONTEXT_WINDOW,
  loadConfig,
  type Model,
  PRESETS,
  type Provider,
} from "./config.ts";
import type { Terminal } from "./terminal.ts";
import { messageOf } from "./text.ts";

const MOST_SHOWN = 60;
const CLAUDE = "claude-opus-5-6";
/** Claude accepts far more, but every step reads the whole conversation again, which costs money. */
const CLAUDE_WINDOW = 200_000;

export async function setup(ui: Terminal): Promise<void> {
  const path = configPath();
  const known = new Map(PRESETS.map((p) => [p.name, p]));
  for (const [name, provider] of loadConfig(path).providers) known.set(name, provider);

  ui.say("Which provider? Claude (anthropic) or any OpenAI-compatible API works.", "bold");
  ui.say(`  ${[...known.keys()].join(", ")}, or type a new name`);
  const providerName = await ui.question("Provider", "nvidia");
  const provider = known.get(providerName) ?? (await newProvider(ui, providerName));

  if (provider.apiKeyEnv && !process.env[provider.apiKeyEnv]) {
    const name = provider.apiKeyEnv;
    ui.notice(`${name} is not set yet. Before starting ModelT, run: export ${name}=...`);
  } else {
    await showModels(ui, provider);
  }

  const claude = provider.apiFormat === "anthropic";
  const id = await ui.question("Model id", claude ? CLAUDE : undefined);
  const shortName = id.slice(id.lastIndexOf("/") + 1).replace(/[^\p{L}\p{N}_.-]+/gu, "-");
  const name = await ui.question("Short name for it", shortName);
  const suggested = claude ? CLAUDE_WINDOW : DEFAULT_CONTEXT_WINDOW;
  const answer = await ui.question("Context window in tokens", String(suggested));
  const contextWindow = Number(answer.replaceAll(/[,_]/g, ""));
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 4_000) {
    throw new ConfigError("The context window must be a number of at least 4000.");
  }
  addModel(path, { provider, name, id, contextWindow });
  ui.say(`Saved to ${path}. '${name}' is now the default.`, "green");
  ui.say("Next: `modelt check` tests it, then `modelt` starts a chat.");
}

async function newProvider(ui: Terminal, name: string): Promise<Provider> {
  const baseUrl = await ui.question("Base URL (usually ends in /v1)");
  const apiKeyEnv = await ui.question("Environment variable that holds the API key (blank if none)", "");
  if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new ConfigError("That is not a variable name. Enter its name, such as MY_API_KEY, not the key.");
  }
  return { name, apiFormat: "openai", baseUrl, apiKeyEnv: apiKeyEnv || undefined };
}

async function showModels(ui: Terminal, provider: Provider): Promise<void> {
  const model: Model = {
    name: "",
    id: "",
    provider,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    sendReasoning: true,
    extraBody: {},
  };
  try {
    const ids = await listModels(model);
    ui.say(`${ids.length} models available:\n  ${ids.slice(0, MOST_SHOWN).join("\n  ")}`);
    if (ids.length > MOST_SHOWN) ui.say(`  ... and ${ids.length - MOST_SHOWN} more`);
  } catch (error) {
    ui.notice(`Could not list the models (${messageOf(error)}). You can still type an id.`);
  }
}
