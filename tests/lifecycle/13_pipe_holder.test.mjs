import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { mkTmpDir, fakeInvocation, makeAgentDefinition, makeResolvedConfig } from "../support/unit-harness.mjs";
import { importSrc } from "../support/src.mjs";

const { runTask, newRunningResult } = await importSrc("dispatch.ts");

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function dispatchWith(script, config) {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const scriptDir = mkTmpDir("fake-pi-script-");
  const pidFile = path.join(scriptDir, "leak.pids");
  const agent = makeAgentDefinition(agentsRoot, "holder");
  const scriptPath = path.join(scriptDir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const prev = { s: process.env.FAKE_PI_SCRIPT, p: process.env.FAKE_PI_LEAK_PID_FILE };
  process.env.FAKE_PI_SCRIPT = scriptPath;
  process.env.FAKE_PI_LEAK_PID_FILE = pidFile;
  try {
    const t0 = Date.now();
    const result = await Promise.race([
      runTask({
        invocation: fakeInvocation(),
        agent,
        request: { agent: agent.name, task: "x" },
        index: 0,
        parentCwd: project,
        agentDir: agentsRoot,
        config: config ?? makeResolvedConfig(),
        result: newRunningResult(0, { agent: agent.name, task: "x" }),
      }),
      new Promise((r) => setTimeout(() => r("HUNG"), 15_000)),
    ]);
    return { result, elapsed: Date.now() - t0, pidFile };
  } finally {
    if (prev.s === undefined) delete process.env.FAKE_PI_SCRIPT;
    else process.env.FAKE_PI_SCRIPT = prev.s;
    if (prev.p === undefined) delete process.env.FAKE_PI_LEAK_PID_FILE;
    else process.env.FAKE_PI_LEAK_PID_FILE = prev.p;
  }
}

function killLeaks(pidFile) {
  if (!existsSync(pidFile)) return;
  for (const l of readFileSync(pidFile, "utf8").split("\n").filter(Boolean)) {
    try {
      process.kill(Number(l), "SIGKILL");
    } catch {}
  }
}

const events = ['{"type":"message_start"}\n', '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}\n'];

test("Bug C: a child that exits while a detached descendant still holds its stdout does not hang the dispatch", async () => {
  const { result, elapsed, pidFile } = await dispatchWith({ chunks: events, exitCode: 0, delayMsBetweenChunks: 20, leakPipeMs: 60_000 });
  try {
    assert.notEqual(result, "HUNG", "runTask never resolved: it waits for 'close', which needs every holder of the pipe to exit");
    assert.equal(result.status, "ok");
    assert.match(result.retainedText, /done/);
    assert.ok(elapsed < 10_000, `took ${elapsed} ms`);
  } finally {
    killLeaks(pidFile);
  }
});
