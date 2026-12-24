/** Runs commands so that everything they start can be stopped. */

import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Interrupted } from "./text.ts";

const MAX_OUTPUT_BYTES = 50_000_000;

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number; // seconds
  keepBytes: number; // how much output to return, half from the start and half from the end
  signal?: AbortSignal;
}

export interface Finished {
  code: number | undefined; // undefined if it did not end by itself
  status: string;
  output: string;
}

export async function execute(command: [string, ...string[]], options: RunOptions): Promise<Finished> {
  if (options.signal?.aborted) throw new Interrupted();
  // A file rather than a pipe: a leftover background process cannot keep us waiting on it.
  const folder = mkdtempSync(join(tmpdir(), "modelt-"));
  const out = openSync(join(folder, "output"), "w+", 0o600);
  rmSync(folder, { recursive: true });
  try {
    const { code, status } = await waitFor(command, options, out);
    if (options.signal?.aborted) throw new Interrupted();
    return { code, status, output: readEnds(out, options.keepBytes) };
  } finally {
    closeSync(out);
  }
}

function waitFor(command: [string, ...string[]], options: RunOptions, out: number) {
  return new Promise<{ code: number | undefined; status: string }>((resolve, reject) => {
    const [program, ...args] = command;
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", out, out],
      detached: true, // its own process group, so the whole group can be stopped
    });
    let stopped: string | undefined;
    const stop = (why: string) => {
      stopped ??= why;
      killGroup(child.pid);
    };
    const interrupt = () => stop("interrupted");
    const timer = setTimeout(() => stop(`stopped after ${options.timeout} seconds`), options.timeout * 1000);
    const sizeCheck = setInterval(() => {
      if (fstatSync(out).size > MAX_OUTPUT_BYTES) stop("stopped: too much output");
    }, 100);
    const cleanUp = () => {
      clearTimeout(timer);
      clearInterval(sizeCheck);
      options.signal?.removeEventListener("abort", interrupt);
    };
    options.signal?.addEventListener("abort", interrupt);
    child.on("error", (error) => {
      cleanUp();
      reject(error);
    });
    child.on("exit", (code, signal) => {
      cleanUp();
      killGroup(child.pid); // whatever it left running in the background
      if (stopped !== undefined) resolve({ code: undefined, status: stopped });
      else if (code !== null) resolve({ code, status: `exit code ${code}` });
      else resolve({ code: undefined, status: `ended by ${signal}` });
    });
  });
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Nothing left to stop.
  }
}

function readEnds(file: number, keep: number): string {
  const size = fstatSync(file).size;
  if (size <= keep) return readPart(file, 0, size).toString("utf8");
  const half = Math.floor(keep / 2);
  const start = readPart(file, 0, half).toString("utf8");
  const end = readPart(file, size - half, half).toString("utf8");
  return `${start}\n[... ${size - 2 * half} bytes left out ...]\n${end}`;
}

function readPart(file: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const count = readSync(file, buffer, done, length - done, position + done);
    if (count === 0) break;
    done += count;
  }
  return buffer.subarray(0, done);
}

export function isInstalled(program: string): boolean {
  return (process.env.PATH ?? "").split(delimiter).some((folder) => {
    if (!folder) return false;
    try {
      accessSync(join(folder, program), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
