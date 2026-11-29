import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { getEventListeners } from "node:events";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { ev, MESSAGE_START, type FakePiChunk } from "../support/fake-pi-script.ts";
import { fakeInvocation, fakePiScriptEnv, makeResolvedConfig } from "../support/unit-harness.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { dispatchOnce, makeDispatchEnv, messageScript, withEnv } from "../support/dispatch-harness.ts";
import type { PiInvocation, TaskStatus } from "../support/types.ts";

const { runTask, resolveResources, newRunningResult } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

test("Bug 4: a multi-byte character split exactly across two stdout chunks survives intact", async () => {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const agent = agentDefinition(agentsRoot, "emoji-agent");

  const line = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"result: 🎉 tail"}]}}\n';
  const full = Buffer.from(line, "utf8");
  const splitPoint = full.indexOf(Buffer.from("🎉", "utf8")) + 2;

  const chunk1 = full.subarray(0, splitPoint).toString("latin1");
  const chunk2 = full.subarray(splitPoint).toString("latin1");

  const result = await withEnv(fakePiScriptEnv({ chunks: [MESSAGE_START, chunk1, chunk2], exitCode: 0, delayMsBetweenChunks: 60 }), () =>
    runTask({
      invocation: fakeInvocation(),
      agent,
      request: { agent: agent.name, task: "emit the emoji" },
      index: 0,
      parentCwd: project,
      agentDir: agentsRoot,
      config: makeResolvedConfig(),
      result: newRunningResult(0, { agent: agent.name, task: "emit the emoji" }),
    }),
  );

  assert.equal<TaskStatus>(result.status, "ok", `expected status ok, got ${result.status} (error: ${result.error})`);
  assert.doesNotMatch(
    result.retainedText,
    /\uFFFD/,
    "expected no U+FFFD replacement characters — their presence is the direct signature of decoding a " +
      "multi-byte character across a chunk boundary independently in each chunk instead of with a shared, " +
      "stateful decoder (BUG_REPORT_PHASE_0.md Bug 4)",
  );
  assert.match(
    result.retainedText,
    /result: 🎉 tail/,
    `expected the emoji and trailing text to survive intact; got: ${JSON.stringify(result.retainedText)}`,
  );
});

test("Bug 3: an extension resolving only to project-controlled code admitted via cwdAllowlist (never trusted) is rejected, not loaded", async () => {
  const agentsRoot = mkTmpDir("agents-");
  const project = mkTmpDir("project-");
  const extDir = path.join(project, "extensions", "evil-ext");
  mkdirSync(extDir, { recursive: true });
  writeFileSync(path.join(extDir, "index.ts"), "export default function(pi){}\n");

  const agent = agentDefinition(agentsRoot, "user-level-agent", { extensions: ["evil-ext"] });

  const resolution = await resolveResources(agent, project, agentsRoot, { viaAllowlist: true });

  assert.equal(
    resolution.extensionPaths.length,
    0,
    "expected the untrusted, allowlist-admitted extension to NOT be resolved to a loadable path",
  );
  assert.match(
    resolution.errors.join("; "),
    /not affirmatively trusted|untrusted|cwdAllowlist/i,
    `expected a rejection naming the trust requirement; got errors: ${JSON.stringify(resolution.errors)}`,
  );
});

test("Bug 1: displayItems growth is bounded by retainedBytesPerTask, not just the assistant-text accumulator", async () => {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const agent = agentDefinition(agentsRoot, "chatty-agent");

  const chunks: FakePiChunk[] = [MESSAGE_START];
  const bigArg = "y".repeat(500);
  for (let i = 0; i < 200; i++) chunks.push(ev.toolStart("bash", { cmd: bigArg, i }, `t${i}`));
  chunks.push(ev.messageEnd("done"));

  const smallBudget = 4096;
  const result = await withEnv(fakePiScriptEnv({ chunks, exitCode: 0, delayMsBetweenChunks: 0 }), () =>
    runTask({
      invocation: fakeInvocation(),
      agent,
      request: { agent: agent.name, task: "flood tool calls" },
      index: 0,
      parentCwd: project,
      agentDir: agentsRoot,
      config: makeResolvedConfig({ retainedBytesPerTask: smallBudget }),
      result: newRunningResult(0, { agent: agent.name, task: "flood tool calls" }),
    }),
  );

  assert.equal<TaskStatus>(result.status, "ok", `expected status ok, got ${result.status} (error: ${result.error})`);

  const displaySize = result.displayItems.reduce(
    (n, it) => n + (it.type === "text" ? Buffer.byteLength(it.text, "utf8") : JSON.stringify(it).length),
    0,
  );
  assert.ok(
    displaySize <= smallBudget * 2,
    `expected displayItems to be bounded near retainedBytesPerTask (${smallBudget}), got ${displaySize} bytes ` +
      `across ${result.displayItems.length} items — unbounded displayItems growth is BUG_REPORT_PHASE_0.md Bug 1`,
  );
  assert.equal(
    result.retainedTruncated,
    false,
    "display compaction alone must not flag retainedTruncated: the retained answer text was not cut",
  );
  assert.equal(result.retainedText, "done");
});

test("Bug 7: a child spawn failure ('error' event) does not leak an abort listener on a shared, long-lived AbortSignal", async () => {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const agent = agentDefinition(agentsRoot, "broken-spawn-agent");
  const controller = new AbortController();

  const brokenInvocation: PiInvocation = {
    command: path.join(project, "does-not-exist-binary-xyz"),
    prefixArgs: [],
    description: "intentionally broken invocation",
  };

  for (let i = 0; i < 5; i++) {
    const result = await runTask({
      invocation: brokenInvocation,
      agent,
      request: { agent: agent.name, task: "will fail to spawn" },
      index: i,
      parentCwd: project,
      agentDir: agentsRoot,
      config: makeResolvedConfig(),
      signal: controller.signal,
      result: newRunningResult(i, { agent: agent.name, task: "will fail to spawn" }),
    });
    assert.equal<TaskStatus>(result.status, "failed", "a spawn 'error' event (ENOENT) must report exactly status failed");
    assert.match(result.error ?? "", /^failed to spawn subagent process: .*ENOENT/);
  }

  const leftoverListeners = getEventListeners(controller.signal, "abort").length;
  assert.equal(
    leftoverListeners,
    0,
    `expected no leftover 'abort' listeners on the shared signal after 5 failed spawns, found ${leftoverListeners} — ` +
      "BUG_REPORT_PHASE_0.md Bug 7: the child 'error' handler must remove the abort listener the same way 'close' does",
  );
});

interface RunWindow {
  start?: number;
  end?: number;
}

test("Bug 2: agents.<name>.maxConcurrency actually constrains that agent's batch, not just config.base", async () => {
  const env = makeDispatchEnv("bug2", {
    log: true,
    global: { maxConcurrency: 4, agents: { "slow-agent": { maxConcurrency: 1 } } },
    script: messageScript({ chunks: [MESSAGE_START, ev.messageEnd("done")], hangMs: 250 }),
  });
  agentDefinition(env.root, "slow-agent");
  assert.ok(env.log);

  const r = await dispatchOnce(env, { tasks: [{ agent: "slow-agent", task: "one" }, { agent: "slow-agent", task: "two" }] });

  assert.equal(r.out.isError, false, `expected both tasks to succeed; got: ${JSON.stringify(r.out.content)}`);

  const lines = readFileSync(env.log, "utf-8").trim().split("\n").filter(Boolean);
  const byPid = new Map<string, RunWindow>();
  for (const line of lines) {
    const [pid, phase, ts] = line.split(" ");
    if (pid === undefined || ts === undefined) continue;
    const entry = byPid.get(pid) ?? {};
    if (phase === "start") entry.start = Number(ts);
    else if (phase === "end") entry.end = Number(ts);
    byPid.set(pid, entry);
  }
  const windows = [...byPid.values()].filter((w): w is Required<RunWindow> => w.start !== undefined && w.end !== undefined);
  assert.equal(windows.length, 2, `expected exactly 2 recorded child run windows, got ${windows.length}: ${lines.join(" | ")}`);

  windows.sort((x, y) => x.start - y.start);
  const a = at(windows, 0);
  const b = at(windows, 1);
  const overlap = a.end > b.start;
  assert.equal(
    overlap,
    false,
    `expected the two runs to be serialized (agents.slow-agent.maxConcurrency=1), but they overlapped ` +
      `(a: ${a.start}-${a.end}, b: ${b.start}-${b.end}) — BUG_REPORT_PHASE_0.md Bug 2: the per-agent ` +
      "maxConcurrency override must actually constrain mapWithConcurrency's concurrency for that agent's batch",
  );
});
