import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Denied, isSecret, realLocation } from "../src/permissions.ts";
import { clip } from "../src/text.ts";
import { ToolError } from "../src/tools/definitions.ts";
import { makeWorkspace, setEnv } from "./helpers.ts";

test("edits only what was read and is unambiguous", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const file = join(project, "a.py");
  writeFileSync(file, "one\ntwo\ntwo\n");
  const edit = (from: string, to: string) =>
    tools.run("edit_file", { path: "a.py", old_text: from, new_text: to });
  await assert.rejects(edit("one", "1"), /read the file/);
  await tools.run("read_file", { path: "a.py" });
  await assert.rejects(edit("two", "2"), /2 times/);
  await assert.rejects(edit("three", "3"), /not found/);
  await edit("one", "1");
  await edit("1\ntwo", "1\n2"); // its own change does not count as someone else's
  assert.equal(readFileSync(file, "utf8"), "1\n2\ntwo\n");
  writeFileSync(file, "someone else\n");
  await assert.rejects(edit("someone", "x"), /changed since/);
});

test("replacement patterns in new text are taken literally", async (t) => {
  const { tools, project } = makeWorkspace(t);
  writeFileSync(join(project, "a.js"), "PRICE\n");
  await tools.run("read_file", { path: "a.js" });
  await tools.run("edit_file", { path: "a.js", old_text: "PRICE", new_text: "$& $1 $$" });
  assert.equal(readFileSync(join(project, "a.js"), "utf8"), "$& $1 $$\n");
});

test("a change during approval is not overwritten", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const file = join(project, "a.py");
  writeFileSync(file, "one\n");
  await tools.run("read_file", { path: "a.py" });
  tools.permissions.ask = async () => {
    writeFileSync(file, "mine\n");
    return "yes";
  };
  const edit = tools.run("edit_file", { path: "a.py", old_text: "one", new_text: "two" });
  await assert.rejects(edit, /while waiting/);
  assert.equal(readFileSync(file, "utf8"), "mine\n");
});

test("Windows line endings survive", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const file = join(project, "a.txt");
  writeFileSync(file, "one\r\ntwo\r\n");
  await tools.run("read_file", { path: "a.txt" });
  await tools.run("edit_file", { path: "a.txt", old_text: "one\ntwo", new_text: "1\n2" });
  assert.equal(readFileSync(file, "utf8"), "1\r\n2\r\n");
});

test("the approval shows a readable diff", async (t) => {
  const { tools, project, ui } = makeWorkspace(t);
  writeFileSync(join(project, "a.txt"), "same\nold\n");
  await tools.run("read_file", { path: "a.txt" });
  await tools.run("edit_file", { path: "a.txt", old_text: "old", new_text: "new\t" });
  assert.equal(ui.asked[0]?.detail, "--- a.txt\n+++ a.txt\n@@ -1,2 +1,2 @@\n same\n-old\n+new\t");
  await tools.run("write_file", { path: "b.txt", content: "hi\n" });
  assert.equal(ui.asked[1]?.detail, "--- (new file)\n+++ b.txt\n@@ -0,0 +1,1 @@\n+hi");
});

test("creates, appends and replaces", async (t) => {
  const { tools, project } = makeWorkspace(t);
  await tools.run("write_file", { path: "sub/a.txt", content: "one\n" });
  await tools.run("write_file", { path: "sub/a.txt", content: "two\n", append: "true" });
  assert.equal(readFileSync(join(project, "sub/a.txt"), "utf8"), "one\ntwo\n");
  writeFileSync(join(project, "b.txt"), "keep");
  await assert.rejects(tools.run("write_file", { path: "b.txt", content: "gone" }), /read the file/);
  await assert.rejects(tools.run("write_file", { path: "sub", content: "x" }), /is a folder/);
});

test("reads ranges and refuses binary files", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`);
  writeFileSync(join(project, "a.txt"), lines.join(""));
  const out = await tools.run("read_file", { path: "a.txt", offset: "3", limit: 2 });
  assert.equal(out, "3\tline 3\n4\tline 4\n[10 lines in total; continue with offset=5]");
  await assert.rejects(tools.run("read_file", { path: "a.txt", offset: 50 }), /only 10 lines/);
  writeFileSync(join(project, "b.bin"), Buffer.from([0, 1]));
  writeFileSync(join(project, "c.bin"), Buffer.from([0xff, 0xfe, 0x41]));
  await assert.rejects(tools.run("read_file", { path: "b.bin" }), /not a UTF-8/);
  await assert.rejects(tools.run("read_file", { path: "c.bin" }), /not a UTF-8/);
  assert.equal(await tools.run("read_file", { path: "." }), "a.txt\nb.bin\nc.bin");
});

test("a long file says how to continue", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const lines = Array.from({ length: 3000 }, (_, i) => `${"x".repeat(50)} ${i + 1}\n`);
  writeFileSync(join(project, "a.txt"), lines.join(""));
  const out = await tools.run("read_file", { path: "a.txt" });
  const offset = Number(out.match(/offset=(\d+)\]$/)?.[1]);
  assert(
    out
      .split("\n")
      .at(-2)
      ?.endsWith(` ${offset - 1}`),
  );
  assert(out.length <= tools.maxOutput);
});

test("checks arguments", async (t) => {
  const { tools } = makeWorkspace(t);
  await assert.rejects(tools.run("read_file", {}), /missing argument path/);
  await assert.rejects(tools.run("read_file", { path: 5 }), /must be a string/);
  await assert.rejects(tools.run("read_file", { path: "a", limit: "many" }), /must be an integer/);
  await assert.rejects(tools.run("read_file", { path: "a", colour: "red" }), /unknown argument colour/);
  await assert.rejects(tools.run("read_file", { path: "a", constructor: "x" }), /unknown argument/);
  await assert.rejects(tools.run("fly", {}), /no tool called fly/);
});

test("asks before reading secrets and anything outside the project", async (t) => {
  const { tools, project, folder, ui } = makeWorkspace(t);
  writeFileSync(join(project, "a.txt"), "a");
  writeFileSync(join(project, ".env"), "KEY=1");
  writeFileSync(join(folder, "outside.txt"), "o");
  symlinkSync(join(folder, "outside.txt"), join(project, "link"));
  await tools.run("read_file", { path: "a.txt" });
  assert.deepEqual(ui.asked, []);
  for (const path of [".env", "../outside.txt", "link"]) {
    ui.answers = ["no"];
    await assert.rejects(tools.run("read_file", { path }), Denied);
  }
  assert.equal(ui.asked.length, 3);
});

test("a dangling link does not count as inside the project", async (t) => {
  const { project, folder } = makeWorkspace(t);
  symlinkSync("../not-there-yet.txt", join(project, "link"));
  assert.equal(realLocation("link", project), join(folder, "not-there-yet.txt"));
  assert.equal(realLocation("new/../b/c.txt", project), join(project, "b/c.txt"));
  symlinkSync("loop", join(project, "loop"));
  assert.throws(() => realLocation("loop", project), /too many links/);
});

test("'always' covers only what it says", async (t) => {
  const { tools, ui } = makeWorkspace(t);
  ui.answers = ["always"];
  await tools.run("bash", { command: "echo hi" });
  await tools.run("bash", { command: "echo hi" });
  assert.equal(ui.asked.length, 1);
  await tools.run("bash", { command: "echo hi; echo more" });
  assert.equal(ui.asked.length, 2);
  ui.answers = ["always"];
  await tools.run("write_file", { path: "a.txt", content: "a" });
  await tools.run("write_file", { path: "b.txt", content: "b" });
  assert.equal(ui.asked.length, 3);
  for (const path of [".git/hooks/pre-commit", ".env", "../out.txt"]) {
    await tools.run("write_file", { path, content: "x" });
  }
  assert.equal(ui.asked.length, 6);
});

test("recognizes secret names", () => {
  for (const name of [".env", ".env.local", "id_rsa", "x.pem", ".ssh/config", ".ENV"]) {
    assert(isSecret(`/p/${name}`), name);
  }
  for (const name of [".env.example", "environment.py", "keys.py", "xpem"]) {
    assert(!isSecret(`/p/${name}`), name);
  }
});

for (const ripgrep of [true, false]) {
  test(`searches files with ${ripgrep ? "rg" : "grep"}`, async (t) => {
    const { tools, project, ui } = makeWorkspace(t, { ripgrep });
    writeFileSync(join(project, "a.py"), "needle = 1\n");
    mkdirSync(join(project, ".ssh"));
    for (const name of ["b.txt", "server.pem", ".env", ".ssh/config"]) {
      writeFileSync(join(project, name), "needle\n");
    }
    const out = await tools.run("grep", { pattern: "need.e" });
    assert.match(out, /a\.py:1:needle = 1/);
    assert.match(out, /b\.txt/);
    assert.doesNotMatch(out, /pem|\.env|\.ssh/);
    assert.doesNotMatch(await tools.run("grep", { pattern: "needle", glob: "*.py" }), /b\.txt/);
    assert.doesNotMatch(await tools.run("grep", { pattern: "needle", glob: "*.pem" }), /pem/);
    assert.equal(await tools.run("grep", { pattern: "-nothing" }), "No matches.");
    await assert.rejects(tools.run("grep", { pattern: "(" }), ToolError);
    assert.deepEqual(ui.asked, []);
  });
}

test("commands return their output and do not see keys", async (t) => {
  const { tools } = makeWorkspace(t);
  setEnv(t, { FAKE_KEY: "sekrit" });
  const out = await tools.run("bash", { command: "echo out; echo err >&2; echo key=$FAKE_KEY; exit 3" });
  assert.equal(out, "out\nerr\nkey=\n[exit code 3]");
});

test("a timeout stops children too", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const started = performance.now();
  const out = await tools.run("bash", {
    command: "sleep 300 & echo $! > pid; sleep 300",
    timeout: 1,
  });
  assert.match(out, /stopped after 1 seconds/);
  assert(performance.now() - started < 5000);
  await assertGone(Number(readFileSync(join(project, "pid"), "utf8")));
});

test("does not wait for background processes", async (t) => {
  const { tools, project } = makeWorkspace(t);
  const started = performance.now();
  const out = await tools.run("bash", { command: "sleep 300 & echo $! > pid; echo started" });
  assert.match(out, /started/);
  assert(performance.now() - started < 5000);
  await assertGone(Number(readFileSync(join(project, "pid"), "utf8")));
});

async function assertGone(pid: number): Promise<void> {
  for (let i = 0; i < 50; i++) {
    let state = "";
    try {
      state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      // ps fails when there is no such process.
    }
    if (!state || state.startsWith("Z")) return;
    await delay(100);
  }
  process.kill(pid, "SIGKILL");
  assert.fail("the child process is still running");
}

test("long output keeps both ends", async (t) => {
  const { tools } = makeWorkspace(t);
  const out = await tools.run("bash", { command: "echo first; seq 1 200000; echo last" });
  assert(out.startsWith("first"));
  assert.match(out, /last\n\[exit code 0\]/);
  assert.match(out, /left out/);
  assert(out.length < tools.maxOutput + 100);
  assert.equal(clip("short", 100), "short");
  assert(clip("😀".repeat(50), 33).isWellFormed());
});
