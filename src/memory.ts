/** Long-term memory: short facts kept between sessions, with full-text search. */

import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { today } from "./text.ts";

const MAX_LENGTH = 2_000;

export interface Memory {
  id: number;
  text: string;
  project: string; // "" means it applies everywhere
  created: string;
}

export function describeMemory(m: Memory): string {
  return `[${m.id}] ${m.text} (${m.project ? "this project" : "global"}, ${m.created})`;
}

export class MemoryStore {
  readonly #project: string;
  readonly #db: DatabaseSync;

  constructor(path: string, project: string) {
    this.#project = project;
    this.#db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.#db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS memories USING fts5(" +
        "text, project UNINDEXED, created UNINDEXED, tokenize='porter unicode61')",
    );
  }

  save(input: string, everywhere = false): Memory {
    const text = input.trim();
    if (!text) throw new Error("there is nothing to save");
    if (text.length > MAX_LENGTH) {
      throw new Error(`memories are limited to ${MAX_LENGTH} characters; save a shorter summary`);
    }
    const project = everywhere ? "" : this.#project;
    const created = today();
    const row = this.#db.prepare("INSERT INTO memories VALUES (?, ?, ?)").run(text, project, created);
    return { id: Number(row.lastInsertRowid), text, project, created };
  }

  search(query: string, limit = 10): Memory[] {
    const words = query.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
    if (words.length === 0) return [];
    // Quoting each word stops punctuation in the query being read as search syntax.
    const match = words.map((w) => `"${w}"`).join(" OR ");
    const found = this.#select("memories MATCH ? AND", "ORDER BY rank LIMIT ?", [match], limit);
    if (found.length > 0) return found;
    // The index splits on spaces, so fall back to substrings for languages without them.
    const like = words.map(() => "text LIKE ?").join(" OR ");
    const parts = words.map((w) => `%${w}%`);
    return this.#select(`(${like}) AND`, "ORDER BY rowid DESC LIMIT ?", parts, limit);
  }

  recent(limit = 20): Memory[] {
    return this.#select("", "ORDER BY rowid DESC LIMIT ?", [], limit);
  }

  /** Only touches memories visible here, so another project's cannot go by accident. */
  forget(id: number): boolean {
    const row = this.#db
      .prepare("DELETE FROM memories WHERE rowid = ? AND project IN ('', ?)")
      .run(id, this.#project);
    return Number(row.changes) > 0;
  }

  close(): void {
    this.#db.close();
  }

  #select(where: string, tail: string, before: string[], limit: number): Memory[] {
    const sql = `SELECT rowid AS id, text, project, created FROM memories WHERE ${where} project IN ('', ?) ${tail}`;
    const rows = this.#db.prepare(sql).all(...before, this.#project, limit);
    return rows.map((r) => ({
      id: Number(r.id),
      text: String(r.text),
      project: String(r.project),
      created: String(r.created),
    }));
  }
}
