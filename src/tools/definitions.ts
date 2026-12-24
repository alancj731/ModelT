/** What a tool definition looks like, and checking the arguments of a call against it. */

/** Something the model can fix. The message is sent back to it. */
export class ToolError extends Error {}

type Kind = "string" | "integer" | "boolean";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: Kind; description: string }>;
    required: string[];
    additionalProperties: false;
  };
}

type Params = Record<string, [Kind, string]>;

export function defineTool(
  name: string,
  description: string,
  required: Params,
  optional: Params = {},
): ToolDefinition {
  const properties = Object.fromEntries(
    Object.entries({ ...required, ...optional }).map(([key, [type, text]]) => [
      key,
      { type, description: text },
    ]),
  );
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required: Object.keys(required),
      additionalProperties: false,
    },
  };
}

export type Args = Record<string, string | number | boolean>;

/** Validate arguments, allowing for models that send numbers and booleans as strings. */
export function checkArguments({ name, parameters }: ToolDefinition, given: Record<string, unknown>): Args {
  const { properties, required } = parameters;
  const unknown = Object.keys(given).filter((key) => !Object.hasOwn(properties, key));
  if (unknown.length > 0) {
    const takes = Object.keys(properties).join(", ");
    throw new ToolError(`unknown argument ${unknown.sort().join(", ")}. ${name} takes: ${takes}`);
  }
  const args: Args = {};
  for (const [key, { type }] of Object.entries(properties)) {
    const value = given[key];
    if (value === undefined || value === null) continue;
    const converted = convert(value, type);
    if (converted === undefined) {
      throw new ToolError(`${key} must be ${type === "integer" ? "an" : "a"} ${type}`);
    }
    args[key] = converted;
  }
  const missing = required.filter((key) => !Object.hasOwn(args, key));
  if (missing.length > 0) throw new ToolError(`missing argument ${missing.join(", ")}`);
  return args;
}

function convert(value: unknown, kind: Kind): string | number | boolean | undefined {
  if (kind === "string") return typeof value === "string" ? value : undefined;
  if (kind === "boolean") {
    if (typeof value === "boolean") return value;
    const word = typeof value === "string" ? value.toLowerCase() : "";
    return word === "true" ? true : word === "false" ? false : undefined;
  }
  const number = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? (number as number) : undefined;
}
