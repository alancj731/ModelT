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

function code(character: string): string {
  return `\\x${(character.codePointAt(0) ?? 0).toString(16).padStart(2, "0")}`;
}

export function visible(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(HIDDEN, code);
}

/** Columns in the terminal. Counts some narrow characters as wide, but never the other way round. */
function columns(character: string): number {
  return (character.codePointAt(0) ?? 0) < 0x1100 ? 1 : 2;
}

/**
 * Text from a stranger, made safe to show after a label: line breaks and rows of spaces become one space,
 * hidden characters become codes, and the middle is left out if it needs more than `limit` columns. If the
 * terminal had to wrap it, the rest could look like a line of its own.
 */
export function oneLine(text: string, limit: number): string {
  const shown = text
    .toWellFormed()
    .replace(/[^\S\ufeff]+/g, " ") // \s includes \ufeff, which is hidden and not a space
    .replace(/^ | $/g, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, code);
  const characters = [...shown];
  if (characters.reduce((sum, c) => sum + columns(c), 0) <= limit) return shown;
  const mark = "[...]";
  const fitting = (from: string[]) => {
    const taken: string[] = [];
    let room = Math.floor((limit - mark.length) / 2);
    for (const c of from) {
      room -= columns(c);
      if (room < 0) break;
      taken.push(c);
    }
    return taken;
  };
  const end = fitting(characters.toReversed()).reverse();
  return [...fitting(characters), mark, ...end].join("");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** The local date, such as 2026-01-31. */
export function today(now = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The local date and time with the offset from UTC, such as 2026-01-31 04:00 -06:00. */
export function localTime(date: Date): string {
  const offset = -date.getTimezoneOffset(); // Node counts it the other way round
  const minutes = Math.abs(offset);
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  return `${today(date)} ${pad(date.getHours())}:${pad(date.getMinutes())} ${zone}`;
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
