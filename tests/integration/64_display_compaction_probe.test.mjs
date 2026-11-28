import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, fakeInvocation, makeAgentDefinition, makeResolvedConfig } from "../support/unit-harness.mjs";
import { importSrc } from "../support/src.mjs";
import { withEnv } from "../support/dispatch-harness.mjs";

const { runTask, newRunningResult } = await importSrc("dispatch.ts");

for (const [count, budget] of [[200, 4096], [300, 4096], [200, 8192], [5, 4096]]) {
	test(`probe: ${count} tool events then a short answer under budget ${budget}`, async () => {
		const project = mkTmpDir("probe-project-");
		const root = mkTmpDir("probe-agents-");
		const agent = makeAgentDefinition(root, "chatty", { tools: [] });
		const chunks = ['{"type":"message_start"}\n'];
		for (let i = 0; i < count; i++) {
			chunks.push(`${JSON.stringify({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "bash", args: { cmd: "y".repeat(500), i } })}\n`);
		}
		chunks.push('{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}\n');
		const script = path.join(project, "s.json");
		fs.writeFileSync(script, JSON.stringify({ chunks, exitCode: 0, delayMsBetweenChunks: 0 }));
		const result = await withEnv({ FAKE_PI_SCRIPT: script }, () =>
			runTask({
				invocation: fakeInvocation(),
				agent,
				request: { agent: "chatty", task: "t" },
				index: 0,
				parentCwd: project,
				agentDir: root,
				config: makeResolvedConfig({ retainedBytesPerTask: budget }),
				result: newRunningResult(0, { agent: "chatty", task: "t" }),
			}),
		);
		assert.equal(result.status, "ok", result.error);
		assert.equal(result.usage.turns, 1, `turns=${result.usage.turns} retained=${JSON.stringify(result.retainedText)} items=${result.displayItems.length} stderr=${JSON.stringify(result.stderr)}`);
		assert.equal(result.retainedText, "done");
		assert.equal(result.retainedTruncated, false);
	});
}
