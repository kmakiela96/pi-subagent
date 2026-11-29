import test from "node:test";
import assert from "node:assert/strict";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition } from "../support/agents.ts";
import { ev, MESSAGE_START, type FakePiChunk, type FakePiScript } from "../support/fake-pi-script.ts";
import { fakeInvocation, fakePiScriptEnv, makeResolvedConfig } from "../support/unit-harness.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { withEnv } from "../support/dispatch-harness.ts";
import type { ResolvedConfig, TaskResult, TaskStatus } from "../support/types.ts";

const { runTask, newRunningResult } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

const end = (text: string): string => ev.messageEnd(text);

interface TimedRun {
  readonly result: TaskResult;
  readonly elapsed: number;
  readonly cpuMs: number;
}

async function run(script: FakePiScript, config: ResolvedConfig = makeResolvedConfig()): Promise<TimedRun> {
  const project = mkTmpDir("project-");
  const agentsRoot = mkTmpDir("agents-");
  const agent = agentDefinition(agentsRoot, "buf-agent");
  return withEnv(fakePiScriptEnv(script), async () => {
    const t0 = Date.now();
    const cpu0 = process.cpuUsage();
    const result = await runTask({
      invocation: fakeInvocation(),
      agent,
      request: { agent: agent.name, task: "t" },
      index: 0,
      parentCwd: project,
      agentDir: agentsRoot,
      config,
      result: newRunningResult(0, { agent: agent.name, task: "t" }),
    });
    const cpu = process.cpuUsage(cpu0);
    return { result, elapsed: Date.now() - t0, cpuMs: (cpu.user + cpu.system) / 1000 };
  });
}

test("several events in one chunk are all processed", async () => {
  const { result } = await run({ chunks: [MESSAGE_START + end("one") + end("two") + end("three")], delayMsBetweenChunks: 0 });
  assert.equal<TaskStatus>(result.status, "ok");
  assert.equal(result.usage.turns, 3);
  assert.match(result.retainedText, /one[\s\S]*two[\s\S]*three/);
  assert.equal(result.retainedTruncated, false);
});

test("one event split over many tiny chunks, with a multi-byte char, is reassembled", async () => {
  const line = Buffer.from(end("split 🎉 é done"), "utf8");
  const chunks: FakePiChunk[] = [MESSAGE_START];
  for (let i = 0; i < line.length; i += 3) chunks.push(line.subarray(i, i + 3).toString("latin1"));
  const { result } = await run({ chunks, delayMsBetweenChunks: 1 });
  assert.equal<TaskStatus>(result.status, "ok");
  assert.equal(result.usage.turns, 1);
  assert.match(result.retainedText, /split 🎉 é done/);
  assert.doesNotMatch(result.retainedText, /\uFFFD/);
});

test("a final event without trailing newline is still processed", async () => {
  const { result } = await run({ chunks: [MESSAGE_START, end("last").trimEnd()], delayMsBetweenChunks: 0 });
  assert.equal<TaskStatus>(result.status, "ok");
  assert.match(result.retainedText, /last/);
});

test("an event line over the 32MiB parse cap is dropped quickly and later events still count", async () => {
  const config = makeResolvedConfig({ retainedBytesPerTask: 1_048_576 });
  const { result, elapsed, cpuMs } = await run(
    {
      chunks: [
        MESSAGE_START,
        end("before"),
        { prefix: '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"', repeat: "x", count: 40 * 1024 * 1024, suffix: '"}]}}\n' },
        end("after"),
      ],
      delayMsBetweenChunks: 0,
    },
    config,
  );
  assert.equal<TaskStatus>(result.status, "ok", result.error ?? "");
  assert.ok(elapsed < 5000, `elapsed ${elapsed}ms`);
  assert.ok(cpuMs < 5000, `cpu ${cpuMs}ms`);
  assert.equal(result.usage.turns, 2);
  assert.match(result.retainedText, /before[\s\S]*after/);
  assert.doesNotMatch(result.retainedText, /xxxx/);
  assert.equal(result.retainedTruncated, true);
  assert.ok(result.displayItems.some((it) => it.type === "text" && /event dropped: line exceeded parse cap \(1 dropped\)/.test(it.text)));
});
