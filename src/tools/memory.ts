/** The tools for long-term memory: save_memory and search_memory. The store itself is in src/memory.ts. */

import { describeMemory, type MemoryStore } from "../memory.ts";
import { defineTool } from "./definitions.ts";

export const SAVE_MEMORY = defineTool(
  "save_memory",
  "Remember a short fact for later sessions. Never save passwords or keys.",
  { text: ["string", "The fact, understandable on its own"] },
  { everywhere: ["boolean", "True if it applies to all projects, not only this one"] },
);

export function saveMemory(store: MemoryStore, text: string, everywhere: boolean): string {
  return `Saved ${describeMemory(store.save(text, everywhere))}`;
}

export const SEARCH_MEMORY = defineTool(
  "search_memory",
  "Search saved memories by keyword. It matches words, not meaning, so include likely synonyms.",
  { query: ["string", "Words to look for"] },
);

export function searchMemory(store: MemoryStore, query: string): string {
  return store.search(query).map(describeMemory).join("\n") || "No matching memories.";
}
