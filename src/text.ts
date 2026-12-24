/** Small helpers for text and time. */

import { setTimeout as delay } from "node:timers/promises";

/** The user pressed Ctrl-C. */
export class Interrupted extends Error {
  constructor() {
    super("Interrupted by the user.");
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

/** Shorten from the middle, since the start and end usually matter most. */
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  // A cut can split an emoji in two; toWellFormed replaces the halves, which servers would reject.
  const start = text.slice(0, half).toWellFormed();
  const end = text.slice(-half).toWellFormed();
  return `${start}\n[... ${text.length - 2 * half} characters left out ...]\n${end}`;
}

// Control characters and text-direction overrides could make an approval prompt show something
// other than what would run, so they are always displayed as visible codes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export function visible(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(HIDDEN, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** The local date, such as 2026-01-31. */
export function today(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Time, as something tests can replace. Milliseconds throughout. */
export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => performance.now(),
  async sleep(ms, signal) {
    try {
      await delay(ms, undefined, { signal });
    } catch {
      throw new Interrupted();
    }
  },
};
