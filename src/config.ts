/** Which models are available and where data lives. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse, TomlError } from "smol-toml";
import { GMAIL_KEY } from "./tools/gmail/index.ts";
import { SEARCH_KEY } from "./tools/web-search.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;

export const API_FORMATS = ["openai", "anthropic"] as const;
export type ApiFormat = (typeof API_FORMATS)[number];

/** How much work Claude puts into a reply. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const ANTHROPIC_URL = "https://api.anthropic.com";
/** Where the Anthropic SDK looks for a key by itself. */
const ANTHROPIC_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

export interface Provider {
  name: string;
  apiFormat: ApiFormat;
  baseUrl: string;
  apiKeyEnv?: string;
  requestsPerMinute?: number;
}

export interface Model {
  name: string;
  id: string;
  provider: Provider;
  contextWindow: number;
  maxTokens?: number;
  sendReasoning: boolean; // only for the OpenAI-compatible format
  effort?: Effort; // only for the Anthropic format
  extraBody: Record<string, unknown>;
}

/** Starting points offered by `modelt setup`. */
export const PRESETS: readonly Provider[] = [
  {
    name: "nvidia",
    apiFormat: "openai",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    apiKeyEnv: "NVIDIA_API_KEY",
    requestsPerMinute: 40,
  },
  {
    name: "openrouter",
    apiFormat: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
  },
  {
    name: "groq",
    apiFormat: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
  },
  { name: "openai", apiFormat: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
  // No variable: the SDK finds ANTHROPIC_API_KEY or a browser sign-in by itself.
  { name: "anthropic", apiFormat: "anthropic", baseUrl: ANTHROPIC_URL },
  { name: "ollama", apiFormat: "openai", baseUrl: "http://localhost:11434/v1" },
];

/** Used when there is no config file yet. */
export const BUILTIN = `\
default_model = "nemotron"

[providers.nvidia]
base_url = "https://integrate.api.nvidia.com/v1"
api_key_env = "NVIDIA_API_KEY"
requests_per_minute = 40

[models.nemotron]
provider = "nvidia"
id = "nvidia/nemotron-3.5-super-vl-120b-a12b"
context_window = 128000

[models.kimi]
provider = "nvidia"
id = "moonshotai/kimi-k3.1-pro"
context_window = 128000
max_tokens = 16384
`;

export class ConfigError extends Error {}

/** The key for a provider, or undefined when it is configured without one. */
export function apiKey(provider: Provider): string | undefined {
  if (!provider.apiKeyEnv) return undefined;
  const key = (process.env[provider.apiKeyEnv] ?? "").trim();
  if (!key) {
    throw new ConfigError(
      `No API key for '${provider.name}'. Set it in your shell first:\n` +
        `  export ${provider.apiKeyEnv}=...\n` +
        "Or run `modelt setup` to use a different provider.",
    );
  }
  return key;
}

export class Config {
  readonly defaultModel: string;
  readonly providers: ReadonlyMap<string, Provider>;
  readonly models: ReadonlyMap<string, Model>;

  constructor(defaultModel: string, providers: Map<string, Provider>, models: Map<string, Model>) {
    this.defaultModel = defaultModel;
    this.providers = providers;
    this.models = models;
  }

  /** Accepts a configured name, or `provider:model-id` for anything else. */
  resolve(name = this.defaultModel): Model {
    const known = this.models.get(name);
    if (known) return known;
    const colon = name.indexOf(":");
    const provider = this.providers.get(name.slice(0, Math.max(colon, 0)));
    const id = name.slice(colon + 1);
    if (provider && id) {
      return {
        name,
        id,
        provider,
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        sendReasoning: true,
        extraBody: {},
      };
    }
    throw new ConfigError(
      `Unknown model '${name}'. Configured: ${[...this.models.keys()].join(", ") || "none"}. ` +
        `You can also write provider:model-id, with provider one of: ${[...this.providers.keys()].join(", ")}.`,
    );
  }

  /** Variables that commands run by the agent must not see. */
  secretNames(): Set<string> {
    const names = [...this.providers.values(), ...PRESETS].flatMap((p) => p.apiKeyEnv ?? []);
    return new Set([...names, ...ANTHROPIC_VARIABLES, SEARCH_KEY, GMAIL_KEY]);
  }
}

function home(variable: string, fallback: string): string {
  const base = process.env[variable] || join(homedir(), fallback);
  return join(expandHome(base), "modelt");
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

export function configPath(): string {
  const custom = process.env.MODELT_CONFIG;
  return custom ? expandHome(custom) : join(home("XDG_CONFIG_HOME", ".config"), "config.toml");
}

export function dataFolder(): string {
  const path = home("XDG_DATA_HOME", ".local/share");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

export function loadConfig(path = configPath()): Config {
  try {
    return parseConfig(existsSync(path) ? readFileSync(path, "utf8") : BUILTIN);
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(`Problem in ${path}: ${error.message}`);
    throw error;
  }
}

export function parseConfig(text: string): Config {
  const file = new Section("the config", readToml(text));
  const defaultModel = file.string("default_model");
  const providers = new Map<string, Provider>();
  for (const section of file.sections("providers")) {
    const name = section.key;
    const apiFormat = section.choice("api_format", API_FORMATS) ?? "openai";
    providers.set(name, {
      name,
      apiFormat,
      baseUrl:
        apiFormat === "anthropic"
          ? (section.string("base_url") ?? ANTHROPIC_URL)
          : section.required("base_url"),
      apiKeyEnv: section.string("api_key_env"),
      requestsPerMinute: section.count("requests_per_minute"),
    });
    section.finish();
  }
  const models = new Map<string, Model>();
  for (const section of file.sections("models")) {
    const name = section.key;
    const providerName = section.required("provider");
    const provider = providers.get(providerName);
    if (!provider) {
      throw new ConfigError(`model '${name}' uses provider '${providerName}', which is not configured`);
    }
    models.set(name, {
      name,
      id: section.required("id"),
      provider,
      contextWindow: section.count("context_window") ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: section.count("max_tokens"),
      // Read only where it means something, so that it is reported as unknown everywhere else.
      sendReasoning: provider.apiFormat === "openai" ? (section.boolean("send_reasoning") ?? true) : true,
      effort: provider.apiFormat === "anthropic" ? section.choice("effort", EFFORTS) : undefined,
      extraBody: section.table("extra_body") ?? {},
    });
    section.finish();
  }
  file.finish();
  const first = models.keys().next().value;
  if (first === undefined) throw new ConfigError("there are no models. Run `modelt setup` to add one");
  return new Config(defaultModel || first, providers, models);
}

function readToml(text: string): Table {
  try {
    return parse(text);
  } catch (error) {
    if (error instanceof TomlError) throw new ConfigError(error.message);
    throw error;
  }
}

type Table = Record<string, unknown>;

/** Reads one table of the config, and complains about settings nobody asked for. */
class Section {
  readonly label: string;
  readonly key: string;
  readonly #left: Map<string, unknown>;

  constructor(label: string, table: Table, key = "") {
    this.label = label;
    this.key = key;
    this.#left = new Map(Object.entries(table));
  }

  string(key: string): string | undefined {
    return this.#take(key, "text", (v) => typeof v === "string") as string | undefined;
  }

  required(key: string): string {
    const value = this.string(key);
    if (!value) throw new ConfigError(`${this.label} is missing ${key}`);
    return value;
  }

  choice<Choice extends string>(key: string, choices: readonly Choice[]): Choice | undefined {
    const ok = (v: unknown) => (choices as readonly unknown[]).includes(v);
    return this.#take(key, `one of: ${choices.join(", ")}`, ok) as Choice | undefined;
  }

  count(key: string): number | undefined {
    const ok = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
    return this.#take(key, "a whole number above 0", ok) as number | undefined;
  }

  boolean(key: string): boolean | undefined {
    return this.#take(key, "true or false", (v) => typeof v === "boolean") as boolean | undefined;
  }

  table(key: string): Table | undefined {
    const ok = (v: unknown) =>
      typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
    return this.#take(key, "a table", ok) as Table | undefined;
  }

  sections(key: string): Section[] {
    const outer = new Section(key, this.table(key) ?? {});
    return [...outer.#left.keys()].map((name) => {
      const label = `${key}.${name}`;
      const table = outer.table(name);
      if (!table) throw new ConfigError(`${label} must be a table`);
      return new Section(label, table, name);
    });
  }

  finish(): void {
    const [unknown] = this.#left.keys();
    if (unknown !== undefined) throw new ConfigError(`${this.label} has an unknown setting: ${unknown}`);
  }

  #take(key: string, kind: string, ok: (value: unknown) => boolean): unknown {
    const value = this.#left.get(key);
    this.#left.delete(key);
    if (value !== undefined && !ok(value)) throw new ConfigError(`${this.label}: ${key} must be ${kind}`);
    return value;
  }
}

export interface NewModel {
  provider: Provider;
  name: string;
  id: string;
  contextWindow: number;
}

/** Add a model and make it the default. Edits the text so comments survive. */
export function addModel(path: string, model: NewModel): void {
  let text = existsSync(path) ? readFileSync(path, "utf8") : BUILTIN;
  const raw = readToml(text) as { default_model?: string; providers?: Table; models?: Table };
  if (raw.models && Object.hasOwn(raw.models, model.name)) {
    throw new ConfigError(`There is already a model called '${model.name}'.`);
  }
  const q = JSON.stringify; // JSON strings are valid TOML basic strings
  const { provider } = model;
  const added = [""];
  if (!raw.providers || !Object.hasOwn(raw.providers, provider.name)) {
    added.push(`[providers.${q(provider.name)}]`);
    if (provider.apiFormat !== "openai") added.push(`api_format = ${q(provider.apiFormat)}`);
    added.push(`base_url = ${q(provider.baseUrl)}`);
    if (provider.apiKeyEnv) added.push(`api_key_env = ${q(provider.apiKeyEnv)}`);
    if (provider.requestsPerMinute) added.push(`requests_per_minute = ${provider.requestsPerMinute}`);
    added.push("");
  }
  added.push(`[models.${q(model.name)}]`, `provider = ${q(provider.name)}`, `id = ${q(model.id)}`);
  added.push(`context_window = ${model.contextWindow}`, "");

  const setDefault = `default_model = ${q(model.name)}`;
  if (raw.default_model === undefined) text = `${setDefault}\n\n${text}`;
  else text = text.replace(/^default_model\s*=.*$/m, () => setDefault);
  text = `${text.trimEnd()}\n${added.join("\n")}`;
  parseConfig(text); // never write a file we could not read back
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
