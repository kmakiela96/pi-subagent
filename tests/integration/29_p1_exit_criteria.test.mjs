import test from "node:test";
import assert from "node:assert/strict";
import { cleanup } from "../support/helpers.mjs";
import { makeFakeCtx } from "../support/unit-harness.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, loadExtension, startSession, spawnCount } from "../support/dispatch-harness.mjs";

test("run H2 shape (write restricted + edit) is quarantined at session start and refused at dispatch", async () => {
	const env = makeDispatchEnv("p1h2", { log: true });
	try {
		writeAgentWithConfigs(env.root, "bad", { tools: ["write", "edit"], description: "BADDESC", configs: { write: { blockedPaths: ["src/**"] } } });
		writeAgentWithConfigs(env.root, "clean", { tools: ["read"], description: "CLEANDESC" });
		await withEnv(fakePiOverlay(env), async () => {
			const { state } = await loadExtension();
			const notes = [];
			const ctx = makeFakeCtx({ cwd: env.project });
			ctx.ui.notify = (m) => notes.push(m);
			await startSession(state, ctx);
			const q = notes.filter((n) => n.includes("quarantined agent"));
			assert.equal(q.length, 1);
			assert.match(q[0], /"edit".*"write"|"write".*"edit"/s);
			assert.ok(state.tool.description.includes("clean: CLEANDESC"));
			assert.ok(!state.tool.description.includes("BADDESC"));
			const res = await state.tool.execute("c", { tasks: [{ agent: "bad", task: "t" }] }, undefined, undefined, ctx);
			assert.match(res.content[0].text, /edit/);
			assert.equal(spawnCount(env.log), 0, "nothing spawned");
		});
	} finally {
		cleanup(env.agentDir, env.project);
	}
});
