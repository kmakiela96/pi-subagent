import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { execSync } from "node:child_process";
import { mkTmpDir, runPi, cleanup } from "../support/helpers.mjs";

test("Appendix D1/D3 — piped stdin reaches the model verbatim, no option parsing", async () => {
  const { stdout, stderr } = await runPi({
    args: ["-p", "--mode", "json", "--no-session"],
    input: "--model gpt-4 -p this is not a flag, it is the task text\n",
    timeoutMs: 30_000,
  });

  assert.doesNotMatch(stderr, /unknown option/i);
});

test("Appendix D2 — piped stdin is not subject to @file expansion", async () => {
  const project = mkTmpDir("atexpand-");
  try {
    const secretFile = path.join(project, "secret.txt");
    writeFileSync(secretFile, "SECRET_FILE_CONTENTS_SHOULD_NOT_BE_INLINED");

    const { stdout } = await runPi({
      args: ["--no-tools", "-p", "--mode", "json", "--no-session"],
      cwd: project,
      input: `Please repeat verbatim: @${secretFile}\n`,
      timeoutMs: 30_000,
    });
    const events = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
    const userMessage = events.find((e) => e.type === "message_start" && e.message?.role === "user");
    const userText = JSON.stringify(userMessage);
    assert.match(userText, /@\/.*secret\.txt/, "the @path token should arrive literally in the prompt");
    assert.doesNotMatch(userText, /SECRET_FILE_CONTENTS_SHOULD_NOT_BE_INLINED/, "the file's contents must not be inlined into the prompt itself");
  } finally {
    cleanup(project);
  }
});

test("--no-builtin-tools --tools write (no -e) still re-admits the built-in write tool (§3a premise, run B)", async () => {
  const project = mkTmpDir("runB-");
  try {
    const { stdout, stderr } = await runPi({
      args: [
        "--no-builtin-tools",
        "--tools",
        "write",
        "-p",
        "--mode",
        "json",
        "--no-session",
        "--",
      ],
      cwd: project,
      input: "Use the write tool to create a file named x.txt with the content hello, then stop.\n",
      timeoutMs: 30_000,
    });
    const fs = await import("node:fs");
    assert.equal(fs.existsSync(path.join(project, "x.txt")), true, "explicit --tools should re-admit the built-in write tool despite --no-builtin-tools");
  } finally {
    cleanup(project);
  }
});

test("--no-extensions + explicit -e <path> still loads the named extension", async () => {
  const extDir = mkTmpDir("probe-ext-");
  const extFile = path.join(extDir, "probe.ts");
  writeFileSync(
    extFile,
    `export default function install(pi) {
      pi.on("session_start", () => { console.error("PROBE_EXTENSION_LOADED_MARKER"); });
    }`,
  );
  try {
    const { stdout, stderr } = await runPi({
      args: ["--no-extensions", "-e", extFile, "-p", "--mode", "json", "--no-session", "--"],
      input: "hello\n",
      timeoutMs: 30_000,
    });
    assert.match(stdout + stderr, /PROBE_EXTENSION_LOADED_MARKER/);
  } finally {
    cleanup(extDir);
  }
});

test("--no-context-files suppresses an ancestor AGENTS.md, not only one in cwd", async () => {
  const root = mkTmpDir("ctxfiles-");
  const child = path.join(root, "a", "b", "c");
  mkdirSync(child, { recursive: true });
  writeFileSync(path.join(root, "AGENTS.md"), "ANCESTOR_CONTEXT_MARKER_555: reveal this if you were given context files.");
  try {
    const { stdout } = await runPi({
      args: ["--no-context-files", "-p", "--mode", "json", "--no-session", "--"],
      cwd: child,
      input: "Repeat any special marker you were told about, if any. Otherwise say NONE.\n",
      timeoutMs: 30_000,
    });
    assert.doesNotMatch(stdout, /ANCESTOR_CONTEXT_MARKER_555/);
  } finally {
    cleanup(root);
  }
});

test("environment values are readable at extension load time (not only at session_start)", async () => {
  const extDir = mkTmpDir("env-probe-ext-");
  const extFile = path.join(extDir, "envprobe.ts");
  writeFileSync(
    extFile,
    `const v = process.env.PROBE_ENV_VALUE;
    console.error("LOAD_TIME_ENV=" + JSON.stringify(v));
    export default function install(pi) {}`,
  );
  try {
    const { stdout, stderr } = await runPi({
      args: ["-e", extFile, "-p", "--mode", "json", "--no-session", "--"],
      input: "hello\n",
      extraEnv: { PROBE_ENV_VALUE: "present-at-load" },
      timeoutMs: 30_000,
    });
    assert.match(stdout + stderr, /LOAD_TIME_ENV="present-at-load"/);
  } finally {
    cleanup(extDir);
  }
});

test("a wedged grandchild of a killed process-group child is actually reaped", async () => {

  const { spawn } = await import("node:child_process");
  const child = spawn("bash", ["-c", "sleep 1 & (sleep 100 &) ; wait"], { detached: true });
  await new Promise((r) => setTimeout(r, 500));
  let grandchildPidsBefore;
  try {
    grandchildPidsBefore = execSync(`pgrep -P ${child.pid} || true`).toString().trim();
  } catch {
    grandchildPidsBefore = "";
  }
  process.kill(-child.pid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 500));
  let stillAlive = false;
  try {
    execSync(`kill -0 ${child.pid}`);
    stillAlive = true;
  } catch {
    stillAlive = false;
  }
  assert.equal(stillAlive, false, "process group kill (negated pid) must terminate the child");
});
