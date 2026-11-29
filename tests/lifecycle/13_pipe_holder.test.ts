import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition } from "../support/agents.ts";
import { fakeInvocation, fakePiScriptEnv, makeResolvedConfig } from "../support/unit-harness.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { withEnv } from "../support/env.ts";
import { FAKE_PI_ENV, MESSAGE_START, messageEnd, type FakePiScript } from "../support/fake-pi-script.ts";
import type { ResolvedConfig, TaskResult } from "../support/types.ts";

const { runTask, newRunningResult } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

interface Dispatched {
  readonly result: TaskResult | "HUNG";
  readonly elapsed: number;
  readonly pidFile: string;
}

async function dispatchWith(script: FakePiScript, config?: ResolvedConfig): Promise<Dispatched> {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const scriptDir = mkTmpDir("fake-pi-script-");
  const pidFile = path.join(scriptDir, "leak.pids");
  const agent = agentDefinition(agentsRoot, "holder");
  const overlay = { ...fakePiScriptEnv(script), [FAKE_PI_ENV.LEAK_PID_FILE]: pidFile };
  return withEnv(overlay, async () => {
    const t0 = Date.now();
    let hungTimer: NodeJS.Timeout | undefined;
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
      new Promise<"HUNG">((r) => {
        hungTimer = setTimeout(() => r("HUNG"), 15_000);
      }),
    ]).finally(() => clearTimeout(hungTimer));
    return { result, elapsed: Date.now() - t0, pidFile };
  });
}

function killLeaks(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  for (const l of readFileSync(pidFile, "utf8").split("\n").filter(Boolean)) {
    try {
      process.kill(Number(l), "SIGKILL");
    } catch {}
  }
}

const events = [MESSAGE_START, messageEnd()];

test("Bug C: a child that exits while a detached descendant still holds its stdout does not hang the dispatch", async () => {
  const { result, elapsed, pidFile } = await dispatchWith({ chunks: events, exitCode: 0, delayMsBetweenChunks: 20, leakPipeMs: 60_000 });
  try {
    assert.ok(result !== "HUNG", "runTask never resolved: it waits for 'close', which needs every holder of the pipe to exit");
    assert.equal(result.status, "ok");
    assert.match(result.retainedText, /done/);
    assert.ok(elapsed < 10_000, `took ${elapsed} ms`);
  } finally {
    killLeaks(pidFile);
  }
});
