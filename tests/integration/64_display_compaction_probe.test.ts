import test from "node:test";
import assert from "node:assert/strict";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition } from "../support/agents.ts";
import { ev, MESSAGE_START, type FakePiChunk } from "../support/fake-pi-script.ts";
import { fakeInvocation, fakePiScriptEnv, makeResolvedConfig } from "../support/unit-harness.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { withEnv } from "../support/dispatch-harness.ts";
import type { TaskRequest, TaskStatus } from "../support/types.ts";

const { runTask, newRunningResult } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

const PROBES = [[200, 4096], [300, 4096], [200, 8192], [5, 4096]] as const satisfies readonly (readonly [count: number, budget: number])[];

for (const [count, budget] of PROBES) {
	test(`probe: ${count} tool events then a short answer under budget ${budget}`, async () => {
		const project = mkTmpDir("probe-project-");
		const root = mkTmpDir("probe-agents-");
		const agent = agentDefinition(root, "chatty", { tools: [] });
		const chunks: FakePiChunk[] = [MESSAGE_START];
		for (let i = 0; i < count; i++) chunks.push(ev.toolStart("bash", { cmd: "y".repeat(500), i }, `t${i}`));
		chunks.push(ev.messageEnd("done"));
		const request: TaskRequest = { agent: "chatty", task: "t" };
		const result = await withEnv(fakePiScriptEnv({ chunks, exitCode: 0, delayMsBetweenChunks: 0 }), () =>
			runTask({
				invocation: fakeInvocation(),
				agent,
				request,
				index: 0,
				parentCwd: project,
				agentDir: root,
				config: makeResolvedConfig({ retainedBytesPerTask: budget }),
				result: newRunningResult(0, request),
			}),
		);
		assert.equal<TaskStatus>(result.status, "ok", result.error ?? "");
		assert.equal(result.usage.turns, 1, `turns=${result.usage.turns} retained=${JSON.stringify(result.retainedText)} items=${result.displayItems.length} stderr=${JSON.stringify(result.stderr)}`);
		assert.equal(result.retainedText, "done");
		assert.equal(result.retainedTruncated, false);
	});
}
