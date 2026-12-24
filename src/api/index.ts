/** Picks the right client for a model. */

import type { ApiFormat, Model } from "../config.ts";
import type { ConnectionOptions } from "./connection.ts";
import { connectOpenAI, OpenAIClient, openaiFormat } from "./openai.ts";
import type { MessageFormat, ModelClient } from "./types.ts";

export function connect(model: Model, options?: ConnectionOptions): ModelClient {
  switch (model.provider.apiFormat) {
    case "openai":
      return new OpenAIClient(model, options);
  }
}

export function formatFor(name: ApiFormat): MessageFormat {
  switch (name) {
    case "openai":
      return openaiFormat;
  }
}

/** The ids of the models a provider offers. */
export async function listModels(model: Model): Promise<string[]> {
  const ids: string[] = [];
  const sdk = connectOpenAI(model);
  for await (const { id } of sdk.models.list({ timeout: 20_000 })) ids.push(id);
  return ids.sort();
}
