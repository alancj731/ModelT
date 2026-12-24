/** The bash tool, and running commands for the other tools. */

import type { Permissions } from "../permissions.ts";
import { execute, type Finished } from "../process.ts";
import { defineTool } from "./definitions.ts";

/** What running a command needs to know. Toolbox has it. */
export interface ShellContext {
  readonly root: string;
  readonly permissions: Permissions;
  /** Variables that commands do not get to see. */
  readonly secretEnv: Set<string>;
  readonly maxOutput: number;
}

export const BASH = defineTool(
  "bash",
  "Run a shell command in the project folder. Each command starts fresh, so `cd` and variables do " +
    "not carry over. No keyboard input is available. Background processes end with the command.",
  { command: ["string", "The command to run"] },
  { timeout: ["integer", "Seconds before it is stopped (default 120, at most 600)"] },
);

export async function bash(
  context: ShellContext,
  command: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  await context.permissions.shell(command);
  return runShell(context, command, Math.min(Math.max(timeout, 1), 600), signal);
}

/** Runs without asking, for commands the user typed or approved. */
export async function runShell(
  context: ShellContext,
  command: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  const { status, output } = await runCommand(context, ["bash", "-c", command], timeout, signal);
  return `${output.trimEnd()}\n[${status}]`.replace(/^\n+/, "");
}

/** Also without asking. */
export function runCommand(
  { root, secretEnv, maxOutput }: ShellContext,
  command: [string, ...string[]],
  timeout: number,
  signal?: AbortSignal,
): Promise<Finished> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !secretEnv.has(key)));
  // More than Toolbox.run() lets through, so that it can trim to the exact limit.
  return execute(command, { cwd: root, env, timeout, keepBytes: maxOutput * 4, signal });
}
