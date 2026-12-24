/** Picks the right client for a model. */

import type { ApiFormat, Model, Provider } from "../config.ts";
import { AnthropicClient, anthropicFormat, isSignInError, listClaudeModels } from "./anthropic.ts";
import type { ConnectionOptions } from "./connection.ts";
import { connectOpenAI, OpenAIClient, openaiFormat } from "./openai.ts";
import type { MessageFormat, ModelClient } from "./types.ts";

export function connect(model: Model, options?: ConnectionOptions): ModelClient {
  switch (model.provider.apiFormat) {
    case "openai":
      return new OpenAIClient(model, options);
    case "anthropic":
      return new AnthropicClient(model, options);
  }
}

export function formatFor(name: ApiFormat): MessageFormat {
  switch (name) {
    case "openai":
      return openaiFormat;
    case "anthropic":
      return anthropicFormat;
  }
}

/** The ids of the models a provider offers. */
export async function listModels(provider: Provider, signal?: AbortSignal): Promise<string[]> {
  if (provider.apiFormat === "anthropic") return listClaudeModels(provider, signal);
  const ids: string[] = [];
  const sdk = connectOpenAI(provider);
  for await (const { id } of sdk.models.list({ timeout: 20_000, signal })) ids.push(id);
  return ids.sort();
}

/**
 * Why `listModels` failed, in a few words of our own. The original message is left out on purpose: some
 * servers repeat the key in it, and so does Node when a key holds a character that cannot be sent.
 */
export function whyNoList(error: unknown, provider: Provider): string {
  const chain: (Error & { status?: unknown; code?: unknown })[] = [];
  for (let e = error; e instanceof Error; e = e.cause) chain.push(e);
  if (chain.some(isSignInError)) return "there is no working Claude sign-in; try `ant auth login`";
  const status = chain.find((e) => typeof e.status === "number")?.status;
  if (status === 401 || status === 403) {
    return `access was refused (${status})${provider.apiKeyEnv ? `; check ${provider.apiKeyEnv}` : ""}`;
  }
  if (status !== undefined) return `the provider returned an error (${status})`;
  const code = chain.map((e) => e.code).find((c) => typeof c === "string" && /^[A-Z_]+$/.test(c));
  return code ? `could not reach the provider (${code})` : "the list could not be loaded";
}
