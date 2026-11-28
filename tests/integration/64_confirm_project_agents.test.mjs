import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as fs from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { makeAgentDefinition, makeFakeCtx } from "../support/unit-harness.mjs";
import { makeDispatchEnv, fakePiOverlay, withEnv, loadExtension, spawnCount } from "../support/dispatch-harness.mjs";

function build(global) {
	const env = makeDispatchEnv("cpa", { extensionsDir: true, log: true, global });
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	makeAgentDefinition(root, "pa", { tools: ["read"], description: "PROJ-pa" });
	return env;
}

async function run(env, { trusted = false, hasUI = true, answer = true } = {}) {
	const calls = { confirm: [], notify: [] };
	const out = await withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: env.project, isProjectTrusted: false, hasUI });
		ctx.ui.confirm = async (...a) => {
			calls.confirm.push(a);
			return answer;
		};
		ctx.ui.notify = (...a) => calls.notify.push(a);
		if (trusted) new ProjectTrustStore(env.agentDir).set(env.project, true);
		return state.tool.execute("c", { tasks: [{ agent: "pa", task: "t" }] }, undefined, undefined, ctx);
	});
	return { out, text: out.content[0].text, calls, spawned: spawnCount(env.log) };
}

test("confirmProjectAgents default (true): untrusted project prompts via confirm, no notify", async () => {
	const env = build();
	const r = await run(env);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.calls.confirm.length, 1);
	assert.equal(r.calls.notify.length, 0);
	assert.equal(r.spawned, 1);
});

test("confirmProjectAgents true: declining cancels and spawns nothing", async () => {
	const env = build({ confirmProjectAgents: true });
	const r = await run(env, { answer: false });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /not approved/);
	assert.equal(r.calls.confirm.length, 1);
	assert.equal(r.spawned, 0);
});

test("confirmProjectAgents false: no confirm, one warning notify, agent runs", async () => {
	const env = build({ confirmProjectAgents: false });
	const r = await run(env, { answer: false });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.calls.confirm.length, 0);
	assert.equal(r.calls.notify.length, 1);
	assert.match(r.calls.notify[0][0], /confirmation disabled by confirmProjectAgents/);
	assert.equal(r.calls.notify[0][1], "warning");
	assert.equal(r.spawned, 1);
});

for (const setting of [true, false]) {
	test(`headless run still refuses with confirmProjectAgents ${setting}`, async () => {
		const env = build({ confirmProjectAgents: setting });
		const r = await run(env, { hasUI: false });
		assert.equal(r.out.isError, true);
		assert.match(r.text, /affirmatively trusted project/);
		assert.equal(r.calls.confirm.length, 0);
		assert.equal(r.calls.notify.length, 0);
		assert.equal(r.spawned, 0);
	});

	test(`trusted project never prompts or notifies with confirmProjectAgents ${setting}`, async () => {
		const env = build({ confirmProjectAgents: setting });
		const r = await run(env, { trusted: true });
		assert.equal(r.out.isError, false, r.text);
		assert.equal(r.calls.confirm.length, 0);
		assert.equal(r.calls.notify.length, 0);
		assert.equal(r.spawned, 1);
	});
}
