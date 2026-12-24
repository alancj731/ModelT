/** What the user typed before, for the up arrow. Newest first. */

import { appendFileSync, readFileSync } from "node:fs";

const LIMIT = 1_000;

export class History {
  readonly #path: string;
  readonly entries: string[];

  constructor(path: string) {
    this.#path = path;
    this.entries = read(path).slice(-LIMIT).reverse();
  }

  add(text: string): void {
    if (!text || text === this.entries[0]) return;
    this.entries.unshift(text);
    appendFileSync(this.#path, `${JSON.stringify(text)}\n`, { mode: 0o600 });
  }
}

function read(path: string): string[] {
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").split("\n");
  } catch {
    return []; // the first start
  }
  return lines.flatMap((line) => {
    try {
      const text: unknown = JSON.parse(line);
      return typeof text === "string" ? [text] : [];
    } catch {
      return [];
    }
  });
}
