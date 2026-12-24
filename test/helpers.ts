import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { EventKind, Message, MessageFormat } from "../src/api/types.ts";
import type { Model } from "../src/config.ts";
import type { UI } from "../src/loop.ts";
import { MemoryStore } from "../src/memory.ts";
import { type ApprovalRequest, Permissions } from "../src/permissions.ts";
import type { Clock } from "../src/text.ts";
import { Toolbox, type ToolboxOptions } from "../src/tools/index.ts";

/** Records what is shown and answers questions from a list (default: yes). */
export class FakeUI implements UI {
  text = "";
  notices: string[] = [];
  errors: string[] = [];
  asked: ApprovalRequest[] = [];
  answers: (string | Error)[] = [];
  keepGoing = true;

  waiting(): void {}
  endReply(): void {}
  toolStarted(): void {}
  toolFinished(): void {}

  event(kind: EventKind, text: string): void {
    if (kind === "text") this.text += text;
  }
  notice(text: string): void {
    this.notices.push(text);
  }
  error(text: string): void {
    this.errors.push(text);
  }
  async confirm(): Promise<boolean> {
    return this.keepGoing;
  }
  async ask(request: ApprovalRequest): Promise<string> {
    this.asked.push(request);
    const answer = this.answers.shift() ?? "yes";
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

/** Time that passes only when someone sleeps. */
export class FakeClock implements Clock {
  time = 0;
  waits: number[] = []; // seconds
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.waits.push(ms / 1000);
    this.time += ms;
  }
}

/** A folder that is deleted after the test. */
export function temporaryFolder(t: TestContext): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "modelt-test-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    const set = (v: string | undefined) => {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    };
    set(value);
    t.after(() => set(before));
  }
}

export function makeWorkspace(t: TestContext, options: ToolboxOptions = {}) {
  const folder = temporaryFolder(t);
  const project = join(folder, "project");
  mkdirSync(project);
  const ui = new FakeUI();
  const memory = new MemoryStore(join(folder, "memory.db"), project);
  t.after(() => memory.close());
  const permissions = new Permissions(project, (request) => ui.ask(request));
  const tools = new Toolbox(project, permissions, memory, { secretEnv: new Set(["FAKE_KEY"]), ...options });
  return { folder, project, ui, memory, tools };
}

export function fakeModel(baseUrl: string, settings: Partial<Model> = {}): Model {
  return {
    name: "fake",
    id: "fake-model",
    provider: { name: "fake", apiFormat: "openai", baseUrl },
    contextWindow: 128_000,
    sendReasoning: true,
    extraBody: {},
    ...settings,
  };
}

/** Every tool call has one result, directly after it, and there are no stray results. */
export function assertValidHistory(format: MessageFormat, messages: Message[]): void {
  let waiting: string[] = [];
  for (const message of messages) {
    const answers = format.answers(message);
    if (answers !== undefined) {
      assert(waiting.includes(answers), "a result without a call");
      waiting = waiting.filter((id) => id !== answers);
    } else {
      assert.deepEqual(waiting, [], "a call without a result");
      waiting = format.callIds(message);
    }
  }
  assert.deepEqual(waiting, [], "a call without a result");
}
