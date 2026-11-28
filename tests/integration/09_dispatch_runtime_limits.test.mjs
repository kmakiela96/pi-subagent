import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { getEventListeners } from "node:events";
import {
  mkTmpDir,
  fakeInvocation,
  makeAgentDefinition,
  makeResolvedConfig,
  makeFakeExtensionApi,
  makeFakeCtx,
} from "../support/unit-harness.mjs";
import { importSrc } from "../support/src.mjs";

const { runTask, resolveResources, newRunningResult } = await importSrc("dispatch.ts");

test("Bug 4: a multi-byte character split exactly across two stdout chunks survives intact", async () => {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const scriptDir = mkTmpDir("fake-pi-script-");
  const prevScriptEnv = process.env.FAKE_PI_SCRIPT;
  try {
    const agent = makeAgentDefinition(agentsRoot, "emoji-agent");

    const line = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"result: 🎉 tail"}]}}\n';
    const full = Buffer.from(line, "utf8");
    const splitPoint = full.indexOf(Buffer.from("🎉", "utf8")) + 2;

    const chunk1 = full.subarray(0, splitPoint).toString("latin1");
    const chunk2 = full.subarray(splitPoint).toString("latin1");

    const scriptPath = path.join(scriptDir, "script.json");

    writeFileSync(
      scriptPath,
      JSON.stringify({
        chunks: ['{"type":"message_start"}\n', chunk1, chunk2],
        exitCode: 0,
        delayMsBetweenChunks: 60,
      }),
    );
    process.env.FAKE_PI_SCRIPT = scriptPath;

    const result = await runTask({
      invocation: fakeInvocation(),
      agent,
      request: { agent: agent.name, task: "emit the emoji" },
      index: 0,
      parentCwd: project,
      agentDir: agentsRoot,
      config: makeResolvedConfig(),
      result: newRunningResult(0, { agent: agent.name, task: "emit the emoji" }),
    });

    assert.equal(result.status, "ok", `expected status ok, got ${result.status} (error: ${result.error})`);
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
  } finally {
    if (prevScriptEnv === undefined) delete process.env.FAKE_PI_SCRIPT;
    else process.env.FAKE_PI_SCRIPT = prevScriptEnv;
  }
});

test("Bug 3: an extension resolving only to project-controlled code admitted via cwdAllowlist (never trusted) is rejected, not loaded", async () => {
  const agentsRoot = mkTmpDir("agents-");
  const project = mkTmpDir("project-");
  try {
    const extDir = path.join(project, "extensions", "evil-ext");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(path.join(extDir, "index.ts"), "export default function(pi){}\n");

    const agent = makeAgentDefinition(agentsRoot, "user-level-agent", { extensions: ["evil-ext"] });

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
  } finally {

  }
});

test("Bug 1: displayItems growth is bounded by retainedBytesPerTask, not just the assistant-text accumulator", async () => {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const scriptDir = mkTmpDir("fake-pi-script-");
  const prevScriptEnv = process.env.FAKE_PI_SCRIPT;
  try {
    const agent = makeAgentDefinition(agentsRoot, "chatty-agent");

    const chunks = ['{"type":"message_start"}\n'];
    const bigArg = "y".repeat(500);
    for (let i = 0; i < 200; i++) {
      chunks.push(
        `${JSON.stringify({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "bash", args: { cmd: bigArg, i } })}\n`,
      );
    }
    chunks.push('{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}\n');

    const scriptPath = path.join(scriptDir, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ chunks, exitCode: 0, delayMsBetweenChunks: 0 }));
    process.env.FAKE_PI_SCRIPT = scriptPath;

    const smallBudget = 4096;
    const result = await runTask({
      invocation: fakeInvocation(),
      agent,
      request: { agent: agent.name, task: "flood tool calls" },
      index: 0,
      parentCwd: project,
      agentDir: agentsRoot,
      config: makeResolvedConfig({ retainedBytesPerTask: smallBudget }),
      result: newRunningResult(0, { agent: agent.name, task: "flood tool calls" }),
    });

    assert.equal(result.status, "ok", `expected status ok, got ${result.status} (error: ${result.error})`);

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
  } finally {
    if (prevScriptEnv === undefined) delete process.env.FAKE_PI_SCRIPT;
    else process.env.FAKE_PI_SCRIPT = prevScriptEnv;
  }
});

test("Bug 7: a child spawn failure ('error' event) does not leak an abort listener on a shared, long-lived AbortSignal", async () => {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  try {
    const agent = makeAgentDefinition(agentsRoot, "broken-spawn-agent");
    const controller = new AbortController();

    const brokenInvocation = {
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
      assert.equal(result.status, "failed", "a spawn 'error' event (ENOENT) must report exactly status failed");
      assert.match(result.error, /^failed to spawn subagent process: .*ENOENT/);
    }

    const leftoverListeners = getEventListeners(controller.signal, "abort").length;
    assert.equal(
      leftoverListeners,
      0,
      `expected no leftover 'abort' listeners on the shared signal after 5 failed spawns, found ${leftoverListeners} — ` +
        "BUG_REPORT_PHASE_0.md Bug 7: the child 'error' handler must remove the abort listener the same way 'close' does",
    );
  } finally {

  }
});

test("Bug 2: agents.<name>.maxConcurrency actually constrains that agent's batch, not just config.base", async () => {
  const agentDir = mkTmpDir("agentdir-");
  const project = mkTmpDir("project-");
  const prevAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  const prevPiBinEnv = process.env.PI_SUBAGENT_PI_BIN;
  try {
    mkdirSync(path.join(agentDir, "agents"), { recursive: true });
    mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
    makeAgentDefinition(path.join(agentDir, "agents"), "slow-agent");

    writeFileSync(
      path.join(agentDir, "extensions", "subagent.json"),
      JSON.stringify({ maxConcurrency: 4, agents: { "slow-agent": { maxConcurrency: 1 } } }),
    );

    const logFile = path.join(project, "timing.log");
    writeFileSync(logFile, "");
    const sleepMs = 250;
    writeFileSync(
      path.join(project, "fake-pi-script.json"),
      JSON.stringify({
        chunks: [
          '{"type":"message_start"}\n',
          '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}\n',
        ],
        exitCode: 0,
        hangMs: sleepMs,
        delayMsBetweenChunks: 0,
      }),
    );

    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_SUBAGENT_PI_BIN = path.join(process.cwd(), "tests/fixtures/fake-pi.mjs");
    process.env.FAKE_PI_SCRIPT = path.join(project, "fake-pi-script.json");
    process.env.FAKE_PI_LOG = logFile;

    const { pi, state } = makeFakeExtensionApi();
    const indexModule = await importSrc("index.ts");
    indexModule.default(pi);
    assert.ok(state.tool, "expected the subagent tool to have been registered");

    const ctx = makeFakeCtx({ cwd: project, model: undefined });
    const outcome = await state.tool.execute(
      "call-1",
      { tasks: [{ agent: "slow-agent", task: "one" }, { agent: "slow-agent", task: "two" }] },
      undefined,
      undefined,
      ctx,
    );

    assert.equal(outcome.isError, false, `expected both tasks to succeed; got: ${JSON.stringify(outcome.content)}`);

    const lines = readFileSync(logFile, "utf-8").trim().split("\n").filter(Boolean);
    const byPid = new Map();
    for (const line of lines) {
      const [pid, phase, ts] = line.split(" ");
      const entry = byPid.get(pid) ?? {};
      entry[phase] = Number(ts);
      byPid.set(pid, entry);
    }
    const windows = [...byPid.values()].filter((w) => w.start && w.end);
    assert.equal(windows.length, 2, `expected exactly 2 recorded child run windows, got ${windows.length}: ${lines.join(" | ")}`);

    const [a, b] = windows.sort((x, y) => x.start - y.start);
    const overlap = a.end > b.start;
    assert.equal(
      overlap,
      false,
      `expected the two runs to be serialized (agents.slow-agent.maxConcurrency=1), but they overlapped ` +
        `(a: ${a.start}-${a.end}, b: ${b.start}-${b.end}) — BUG_REPORT_PHASE_0.md Bug 2: the per-agent ` +
        "maxConcurrency override must actually constrain mapWithConcurrency's concurrency for that agent's batch",
    );
  } finally {
    if (prevAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDirEnv;
    if (prevPiBinEnv === undefined) delete process.env.PI_SUBAGENT_PI_BIN;
    else process.env.PI_SUBAGENT_PI_BIN = prevPiBinEnv;
    delete process.env.FAKE_PI_SCRIPT;
    delete process.env.FAKE_PI_LOG;
  }
});
